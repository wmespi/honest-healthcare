# Storage schema - Parquet

*Read this when writing a query against the data or changing what the parser
writes. The single home for the on-disk layout.*

Everything is **Parquet** under `data/`, and there is no database.
`du -sh data/*/*` gives the current inventory.
`data/` has one folder for each layer's output, and each layer's container mounts only the folders it reads and writes ([architecture.md](architecture.md#layers)):

- `data/raw/` is ingestion's own: each payer's file list, parse records and rates as filed (`raw/anthem/`, `raw/ambetter/`, `raw/alliant/`, `raw/oscar/`), and every public dataset's download (`raw/downloads/`). Only ingestion reads it.
  `raw/hospital_rates/` holds a hospital's price file only while `etl hospital-rates` reads it ([hospital-rates.md](../ingestion/etl/hospital-rates.md#the-formats)).
- `data/ingestion/` is what ingestion delivers, the contract integration reads: the payer rates, NPPES, the reference datasets and CMS billing.
- `data/serving/` is what integration delivers, the find-care tables the app reads.

**Why Parquet + DuckDB, not a database.** One sequential bulk writer (the ETL) and
read-only analytical queries (the API) — the opposite of OLTP. Columnar ZSTD is far
smaller for repetitive rate data, DuckDB scans only the columns a query needs, and
neither side needs a server process.

---
## Parquet: `data/raw/<payer>/` (ingestion's own: `make parse` turns it into the payer rates below)

One folder per payer (`anthem`, `ambetter`, `alliant`, `oscar`), each with the files below.

| File | Columns |
|---|---|
| `prices/net=<slug>/{name}.parquet` | `file_id`, `group_set_id`, `network_name`, `billing_code_type`, `billing_code`, `negotiation_arrangement`, `negotiated_type`, `negotiated_rate`, `expiration_date`, `service_code`, `billing_class`, `modifier`, `setting` |

One row per **(network × negotiated price)** — NOT fanned out per provider group.
Hive-partitioned by `network_name` (slug = `slugifyNetwork` in `ingestion/etl/extraction/partition.go`); a network-filtered query adds `net = ?` and DuckDB
prunes to the one directory. Join to `group_sets` on `(file_id, group_set_id)` to
expand a price to its provider groups.

- `service_code` — sorted `|`-joined place-of-service array.
- `modifier` — sorted `|`-joined `billing_code_modifier` array: `"26"` = professional
  / physician work, `"TC"` = technical / equipment + facility, `""` = global (most rows). `(billing_code, modifier, service_code, setting)` is what pins a rate
  for a patient.

| File | Columns |
|---|---|
| `group_sets/{name}.parquet` | `file_id`, `group_set_id`, `provider_group_id` |

Deduplicated provider-group rosters. `group_set_id` = FNV-64a of a block's sorted
`provider_reference` ids (`hashGroupSet` in `ingestion/etl/extraction/stream.go`); written once per distinct
roster per file. `prices ⨝ group_sets` reproduces every original
`(code, rate, provider_group)` tuple exactly.

| File | Columns |
|---|---|
| `providers/{name}.parquet` | `file_id`, `provider_group_id`, `network_name`, `npi`, `tin_type`, `tin_value` |
| `codes/{name}.parquet` | `billing_code_type`, `billing_code`, `name`, `description` |
| `index_files.parquet` | `file_id`, `name`, `address`, `location` |
| `index_file_plans.parquet` | `file_id`, `plan_id` |
| `parses/{name}.parquet` | `file_id`, `name`, `address`, `status`, `reason`, `updated_at`, `rates_updated_at`, `finished_at`, `compressed_bytes`, `price_rows`, `provider_rows`, `price_rows_dropped`, `provider_rows_dropped` |

`{name}` is the file's name in the payer's index without `.json.gz` or `.json` (`GA_JBNKMED0001`), and `file_id` is its ID, a hash of its address ([ingestion/etl/discover.md](../ingestion/etl/discover.md#a-files-id)).

`tin_value` is the billing entity's tax id — in Anthem's files it's an **NPI**
(`tin_type` is always `'npi'`), usually an organization's and sometimes a doctor's
own, and in Ambetter's an **EIN** (`tin_type` `'ein'`), published as the file gives it.
Either doubles as a stable practice key: one real
practice recurs across the MRF as many file-local `provider_group_id`s but keeps
one `tin_value`, and it resolves to a name via NPPES (`npi = tin_value`).
The find-care build calls it the biller ([integration/build.md](../integration/build.md#the-find-care-tables)).

`index_files.parquet` is every file this month's index lists, and `index_file_plans.parquet` the Georgia individual-market plans it lists against each, one row per `(file_id, plan_id)`; `make discover` writes both ([ingestion/etl/discover.md](../ingestion/etl/discover.md)).
Parse picks the files `ingestion/etl/targets.yaml` names from them, and its last step reads the link to tell which parsed file prices a network ([ingestion/etl/parse.md](../ingestion/etl/parse.md#publishing-the-rates-by-network)).
`parses/{name}.parquet` is one row saying what the last parse of a file made of it, which decides whether parse downloads it again ([ingestion/etl/parse.md](../ingestion/etl/parse.md#when-parse-downloads-a-file)), and which copy its Parquet is from.

### Why price grain + `group_sets`

The MRF lists every participating provider group under nearly every billing code, so
a flat layout fans out to one row per `(code × price × group × network)`. `prices` +
`group_sets` stores each roster once, and the build re-joins them
(`provider_group_id` is file-local;
[ingestion/etl/mrf-model.md](../ingestion/etl/mrf-model.md#one-plan-one-contract)).

### `network_name`

The structured network label for a price — one member of the
`provider_references[].network_name` array (e.g. `"GA Blue Value HIX Individual
Network"`), one value per row, equal to its `net` partition. A provider group in two
networks lands in both partitions. A price carries no `plan_name`; a plan's network
comes from Georgia's exchange plan file
([ingestion/reference/exchange-plans.md](../ingestion/reference/exchange-plans.md)), and the build picks a
network's rates by this label ([integration/build.md](../integration/build.md#the-find-care-tables)).

## Parquet: `data/ingestion/payer_rates/<payer>/` (the payer rates `make build` reads)

What ingestion hands integration: each target network's rates, keyed on Georgia's exchange network ID, in the same columns for every payer.
`make parse` writes one folder for each payer ([ingestion/etl/parse.md](../ingestion/etl/parse.md#publishing-the-rates-by-network)).
`integration/inputs/datasets.py` declares the columns and key the build checks before reading them, as it does for every dataset in the sections below, which may have more columns than it reads.

| File | Columns |
|---|---|
| `rates.parquet` | `network_id`, `group_set_id`, `billing_code_type`, `billing_code`, `negotiation_arrangement`, `negotiated_type`, `negotiated_rate`, `expiration_date`, `service_code`, `billing_class`, `modifier`, `setting`, `own_label` (true under the network's own labels, false under its file's shared labels) |
| `rate_groups.parquet` | `network_id`, `group_set_id`, `provider_group_id`, unique together |
| `rosters.parquet` | `network_id`, `provider_group_id`, `npi`, `tin_type`, `tin_value` |
| `networks.parquet` | `network_id`, unique, `status`, `file`, `file_updated_at`, `reason`, `unlinked_plans`: one row per target network, with or without rates |

The columns keep CMS's Transparency in Coverage names, as `data/raw/<payer>/` has them.
`networks` says whether a network's rates are `current`, from the payer's latest copy of `file`; `stale`, from an earlier copy, because the latest failed to parse or was skipped; or `missing`, when it has none in the other three files and `file` is empty.
`file_updated_at` is when the payer updated the copy they're from, and `reason` says why they aren't current.
`unlinked_plans` lists the plans on the network that the payer's index doesn't link to `file`, which the build leaves out.
A rate's `group_set_id` lists the provider groups it covers in `rate_groups`, and each group's roster lists its doctors (`npi`) and its billing ID (`tin_value`, an NPI or EIN by `tin_type`).
`rosters` runs to hundreds of millions of rows, every doctor in every group a network's rates use, so it's written as streamed, in no order.

## Parquet - `data/serving/` (the build step's output - [integration/build.md](../integration/build.md), read straight by the API)

`make build` (`integration/build.py`) writes the **only** thing `application/serving/` reads - a missing
table here is a `503` from `GET /api/health`, never a fallback to what ingestion wrote.

| Table | Columns |
|---|---|
| `networks.parquet` | `network_id`, `name`, `prices_status`, `prices_as_of`, `prices_reason`: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `plans.parquet` | `plan_id`, `name`, `carrier`, `metal_level`, `needs_referral`, `network_id`, `deductible`, `plan_ids`: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `premiums.parquet` | `plan_id`, `rating_area`, `age`, `premium`, `tobacco_premium`: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `zips.parquet` | `zip`, `lat`, `lon`: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `services.parquet` | `service_id`, `billing_code`, `family`, `name`, `keywords`, `about`, `could_change`, `asks`, `per`, `preventive_note`, `bills` (a list of `part`, `label`, `billing_class`, `benefits`, `missing_note`, `missing_explain`, `missing_explain_hospital`, `missing_note_practice`, `missing_explain_practice`, in screen order), `code_types` (`CPT`, `HCPCS`, or `MS-DRG`), `extra_bills` (a list of `part`, `label`, `note`, `missing`, `code`), `medicare_rate`, `medicare_facility_rate`: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `families.parquet` | `family`, `name`, `position`, `specialties` (`specialty`, `name`, `benefit`: the kinds of doctor to pick first, in [`integration/specialties.yaml`](../integration/specialties.yaml)'s order, empty for a family that doesn't ask), `measures` (the ids of the quality measures that fit any of its services), `empty_note` (what the screen says when no place has a price): the groups the service picker browses, in `position` order: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `cost_sharing.parquet` | `plan_id`, `benefit`, `label`, `copay`, `coinsurance`, `after_deductible`, `copay_per` (`day` or `stay` when the copay is charged for each), `copay_limited` (a catastrophic plan's copay covers only a limited number of visits before the deductible): one row per plan and benefit: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `places.parquet` | `place_id`, `name`, `kind`, `kind_name`, `address`, `city`, `lat`, `lon`, `phone`, `stars`: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `prices.parquet` | `network_id`, `service_id`, `place_id`, `parts` (`part`, `max`, `terms` (a stay's per day or percent price in words, with `max` empty), `source`: `plan`, `hospital`, or empty with no rate), `several_rates`, `billers`, `providers`, `specialties` (the ids of the kinds of doctor the row's `providers` are, for a family that asks which, else empty), `cash_price` (what a hospital's own price file says it charges when no plan pays; hospitals only); a hospital or center with a fee has a row with empty `billers` and `providers` when no group with a rate is placed there: a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `providers.parquet` | `npi`, `name`, `specialty`, `score`, `specialty_id` (the kind of doctor its specialty counts as, empty when none): a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `extra_bills.parquet` | `network_id`, `service_id`, `part` (`anesthesia`, `pathology`, `doctor`), `code`, `low`, `typical`, `high` (the plan's 10th percentile, median and 90th percentile for the code), `lines`: a find-care table ([build.md](../integration/build.md#extra-bills)) |
| `quality.parquet` | `subject` (a `place_id`, or a clinician's NPI as text), `subject_kind` (`place`, `clinician`), `measure`, `name`, `about`, `source`, `score`, `shown` (how the value reads), `compared` (CMS's comparison in plain words, or the national value), `period`, `position`, `services` (the service ids the measure fits, from [`integration/measures.yaml`](../integration/measures.yaml)): a find-care table ([build.md](../integration/build.md#the-find-care-tables)) |
| `unlocated_places.parquet` | `place_id`, `name`, `kind`, `address`, `city`, `zip`: the places no geocoder can put on the map, which nothing serves ([build.md](../integration/build.md#the-find-care-tables)) |
| `manifest.json` | `built_at`, `rows`: when the build ran and each table's row count, which `GET /api/health` reads |

The entity model: [architecture.md](architecture.md#serving-entity-model).

---

## Parquet - `data/ingestion/nppes/`, `data/ingestion/reference/`, `data/ingestion/cms/`, `data/ingestion/hospital_rates/`

Paths are under `data/ingestion/`, and each file is built by `make reference` with the `STEP` shown.

| File | What it holds |
|---|---|
| `nppes/ga_providers.parquet`<br>[`STEP=nppes`](../ingestion/etl/nppes.md) | Georgia's NPPES providers. Join `taxonomy_code` to `nucc_taxonomy.parquet` for the real specialty label.<br>**Columns:** `npi`, `entity_type`, `org_name`, `last_name`, `first_name`, `taxonomy_code`, `taxonomy_group`, `is_hospital`, `is_clinic`, `address_line1`, `address_line2`, `city`, `state`, `postal_code`, `phone` |
| `nppes/ga_locations.parquet`<br>[`STEP=nppes`](../ingestion/etl/nppes.md) | NPPES's secondary practice locations in Georgia: the other addresses a provider practices at.<br>**Columns:** `npi`, `address_line1`, `address_line2`, `city`, `state`, `postal_code`, `phone` |
| `reference/nucc_taxonomy.parquet`<br>[`STEP=taxonomy-labels`](../ingestion/reference/taxonomy-labels.md) | The NUCC label for each taxonomy code.<br>**Columns:** `taxonomy_code`, `grouping`, `classification`, `specialization`, `display_name`, `specialty`, `is_individual` |
| `cms/ga_provider_service.parquet`<br>[`STEP=cms-utilization`](../ingestion/reference/cms-utilization.md) | One row per Georgia NPI, HCPCS code and place of service billed to Medicare Part B. The find-care build reads who billed each scan, and where, from it.<br>**Columns:** `npi`, `hcpcs_cd`, `place_of_service` (`F` or `O`), `tot_benes`, `tot_srvcs`, `tot_bene_day_srvcs`, `avg_mdcr_alowd_amt`, `provider_type`, `hcpcs_drug_ind`, `year` |
| `reference/medicaid_ga.parquet`<br>[`STEP=medicaid`](../ingestion/reference/medicaid.md) | One row per Georgia NPI and HCPCS code Medicaid shows billed in the latest 12 months of HHS's release, under the servicing NPI, else the billing NPI. The build reads it beside Medicare's as evidence that a doctor does a service.<br>**Columns:** `npi`, `hcpcs_cd`, `claim_lines`, `through` |
| `reference/mips_ga.parquet`<br>[`STEP=mips`](../ingestion/reference/mips.md) | CMS MIPS overall score per Georgia clinician, newest performance year. The source of `providers.score`, which is null for clinicians CMS publishes no score for.<br>**Columns:** `npi`, `mips_score`, `mips_source`, `performance_year` |
| `reference/geocode_addresses.parquet`<br>[`STEP=geocode`](../ingestion/reference/geocode.md) | One row per address and geocoder (`source` is `census` or `openstreetmap`): every address sent and what was answered, so a run sends only new ones. `located` says the answer is a point inside Georgia's bounding box. Empty but `geocoded_on` for an address the geocoder couldn't match.<br>**Columns:** `address_line1`, `address_line2`, `city`, `state`, `postal_code`, `source`, `match_type`, `matched_address`, `latitude`, `longitude`, `located`, `benchmark`, `geocoded_on` |
| `reference/zip_centroids.parquet`<br>[`STEP=zip-centroids`](../ingestion/reference/zip-centroids.md) | Census Gazetteer ZCTA internal points, which the build writes to `zips` for `?zip=` distance.<br>**Columns:** `zip`, `lat`, `lon` |
| `reference/mpfs_ga.parquet`<br>[`STEP=mpfs`](../ingestion/reference/mpfs.md) | The CMS Physician Fee Schedule allowed amount, (work RVU × work GPCI + PE RVU × PE GPCI + MP RVU × MP GPCI) × conversion factor, per Georgia locality. `medicare_allowed` is null for carrier-priced rows (status `C`), and bundled or non-covered statuses are dropped. The source of `services.medicare_rate`. Physician fee schedule only.<br>**Columns:** `billing_code`, `billing_code_type` (`CPT` for 5 digits, else `HCPCS`), `modifier` (empty, `26`, `TC` and others), `pos` (`nonfacility` or `facility`), `locality` (`01` Atlanta or `99` the rest of Georgia), `medicare_allowed`, `status` |
| `reference/opps.parquet`<br>[`STEP=opps`](../ingestion/reference/opps.md) | CMS OPPS Addendum B: the national Medicare hospital-outpatient payment per code. Codes with no dollar rate are dropped. The source of `services.medicare_facility_rate`.<br>**Columns:** `billing_code`, `billing_code_type`, `status_indicator`, `apc`, `payment_rate`, `year` |
| `reference/shoppable_services.parquet`<br>[`STEP=shoppable`](../ingestion/reference/shoppable.md) | CMS's 500 shoppable items and services, one row per code, each with CMS's RBCS classification (null where RBCS has none, such as MS-DRG codes).<br>**Columns:** `billing_code`, `billing_code_type`, `rbcs_category`, `rbcs_subcategory`, `rbcs_family` |
| `reference/dac_ga.parquet`<br>[`STEP=doctors-clinicians`](../ingestion/reference/doctors-clinicians.md) | One row per NPI, from CMS Doctors & Clinicians (Care Compare): a real group-practice identity (`org_pac_id` and name) independent of Anthem's buckets, plus demographics. The build names a doctor's own billing NPI after its CMS group. Georgia only (the NPIs on the parsed rosters, `raw/anthem/providers/`, else `State='GA'`).<br>**Columns:** `npi`, `last_name`, `first_name`, `credential`, `primary_specialty`, `org_pac_id`, `org_name`, `grad_year`, `med_school`, `gender` |
| `reference/dac_locations_ga.parquet`<br>[`STEP=doctors-clinicians`](../ingestion/reference/doctors-clinicians.md) | One row per clinician and Georgia address CMS Doctors & Clinicians lists them practicing at. The build lists a clinician at a place only when one of these is in its building.<br>**Columns:** `npi`, `address_line1`, `address_line2`, `city`, `state`, `postal_code`, `phone` |
| `reference/dac_hospitals_ga.parquet`<br>[`STEP=doctors-clinicians`](../ingestion/reference/doctors-clinicians.md) | One row per clinician and Georgia hospital CMS Facility Affiliation Data says they work at. For a procedure, the build shows a group's rate at a hospital when one of these links one of its doctors to it.<br>**Columns:** `npi`, `ccn` |
| `reference/hospitals_ga.parquet`<br>[`STEP=hospitals`](../ingestion/reference/hospitals.md) | One row per Georgia hospital, from CMS Hospital General Information. `stars` is Medicare's overall rating, null where CMS has none.<br>**Columns:** `ccn`, `name`, `address`, `city`, `state`, `postal_code`, `county`, `phone`, `hospital_type`, `ownership`, `emergency_services`, `stars` |
| `reference/hospital_measures_ga.parquet`<br>`reference/hospital_measures_national.parquet`<br>[`STEP=hospital-measures`](../ingestion/reference/hospital-measures.md) | CMS hospital quality measures per Georgia hospital (OP-10, OP-29, OP-31, OP-32, OP-36, OP-39, HCAHPS summary star) and the national value where CMS publishes one.<br>**Columns:** `ccn`, `measure`, `score`, `compared`, `sample`, `start_date`, `end_date`; national: `measure`, `score`, `start_date`, `end_date` |
| `reference/asc_measures_ga.parquet`<br>`reference/asc_measures_national.parquet`<br>[`STEP=asc-measures`](../ingestion/reference/asc-measures.md) | CMS ASC quality measures per Georgia surgery center and the national values.<br>**Columns:** `npi`, `ccn`, `measure`, `score`, `compared`, `sample`, `period`; national: `measure`, `national`, `median`, `period` |
| `reference/clinician_volume_ga.parquet`<br>[`STEP=clinician-volume`](../ingestion/reference/clinician-volume.md) | CMS procedure volume per Georgia clinician, as CMS reports it (a number or a band such as "1-10").<br>**Columns:** `npi`, `category`, `count`, `percentile`, `displayed`, `published` |
| `hospital_rates/<ccn>.parquet`<br>[`STEP=hospital-rates`](../ingestion/etl/hospital-rates.md) | One file per hospital `ingestion/etl/hospitals.yaml` lists, from its own price file: a row per code and kept payer and plan with a negotiated rate, or, for an item no kept payer prices, the hospital's charges alone, with `payer` and `plan` null. `code_type` is `CPT`, `HCPCS` or `MS-DRG`, and every number is null where the file gives none.<br>**Columns:** `ccn`, `code_type`, `code`, `setting`, `billing_class`, `modifiers`, `payer`, `plan`, `gross_charge`, `cash_price`, `negotiated_dollar`, `negotiated_percentage`, `methodology` |
| `reference/exchange_plans_ga.parquet`<br>[`STEP=exchange-plans`](../ingestion/reference/exchange-plans.md) | One row per medical plan on Georgia's exchange, keyed on its HIOS plan ID. `etl parse` reads it to check the files `ingestion/etl/targets.yaml` names. `network_id` is the issuer and Georgia's network ID (`45334-GAN001`).<br>**Columns:** `plan_id`, `plan_year`, `issuer_id`, `carrier`, `name`, `metal_level`, `plan_type`, `needs_referral`, `network_id`, `deductible` |
| `reference/exchange_networks_ga.parquet`<br>[`STEP=exchange-plans`](../ingestion/reference/exchange-plans.md) | One row per provider network the plans above use.<br>**Columns:** `network_id`, `issuer_id`, `name` |
| `reference/exchange_premiums_ga.parquet`<br>[`STEP=exchange-plans`](../ingestion/reference/exchange-plans.md) | The monthly premium for one person, for ages 0 to 64, where 64 means 64 and over.<br>**Columns:** `plan_id`, `rating_area`, `age`, `premium`, `tobacco_premium` |
| `reference/exchange_cost_sharing_ga.parquet`<br>[`STEP=exchange-plans`](../ingestion/reference/exchange-plans.md) | What each plan above charges the member in network, by benefit, in Georgia's wording, such as `$300.00 Copay after deductible`.<br>**Columns:** `plan_id`, `benefit`, `covered`, `copay`, `coinsurance` |

Test isolation (`data-test/`): [testing.md](testing.md).
