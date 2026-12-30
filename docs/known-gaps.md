# Known gaps

*What is wrong, missing, or deferred - current state only; a fixed gap is deleted, not struck through.
Parser-internal scale issues: [../etl/parse.md](../ingestion/etl/parse.md).
Where the product is headed: [direction.md](direction.md) and epic [#191](https://github.com/wmespi/honest-healthcare/issues/191).*

## Attribution

- **`network_name` is not uniform across files.**
  Some files carry a label with the plan's name (`"GA Blue Value HIX Individual Network"`), and others only Anthem's exchange-wide labels (`"EXCHANGES SPECIALIST GATEKEEPER ON INDIVIDUAL"`), which the Pathway file prices its plans under.
  The parser writes every network a file carries, and nothing maps a label to a plan, so a target names its labels by hand (below).
- **A target's `network_patterns` are hand-written** in
  [`ingestion/etl/targets.yaml`](../ingestion/etl/targets.yaml). The provider probe skips a file whose
  `provider_references[].network_name` matches none of them, so a wrong guess skips
  every file for that plan. It fails loudly (the parse record's `reason` lists the
  labels the file carried; the end-of-run guard exits non-zero when every target file
  is skipped and none has Parquet on disk). Deriving the patterns is the same open
  problem.
- **Coverage is verified for the target network, not quantified in a doc.** Read
  the parse records ([ingestion/etl/parse.md](../ingestion/etl/parse.md#when-parse-downloads-a-file)) and run `make test-live`.

## Data scope

- **Only the services in `integration/services.yaml` have prices.**
  A family in `integration/families.yaml` takes its codes from CMS's shoppable services, and a code shows once the file names it.
  `make build` lists each family's codes a plan prices that have no name yet.
  Hospital stays have no family, and a procedure's anesthesia and pathology are no part of it yet ([#191](https://github.com/wmespi/honest-healthcare/issues/191)).
- **Prices are outpatient professional fee-for-service only.** `biller_rates`
  ([integration/build.md](../integration/build.md#the-find-care-tables)) keeps fee-schedule or
  negotiated dollar rates for an outpatient professional visit. Excluded but still in the
  parsed files: `negotiated_type` of `percentage` (a percent of billed charges, not
  dollars), `per diem` and `derived`; `billing_class='institutional'`;
  `setting='inpatient'`; `negotiation_arrangement='bundle'`. An inpatient or facility view
  is not built.
- **Sentinel / placeholder rates have no discrete tell.** Anthem fills the required
  positive `negotiated_rate` with tiny values on not-separately-priced codes; they
  share every field with real rates. `biller_rates` drops a rate of at most $1 or 5% of
  the median for that service and part on the network, which is deliberately loose, so a
  genuinely cheap contract survives. Tighter cut:
  [#51](https://github.com/wmespi/honest-healthcare/issues/51).

## Provider ↔ procedure

- **CMS utilization is the evidence, with limits.** Anthem's
  `provider_references` are network-administration buckets, not practices, so a
  rollup group "has" every code. Evidence: who billed a code
  ([cms-utilization](../ingestion/reference/cms-utilization.md)), and real practice
  identity ([doctors-clinicians](../ingestion/reference/doctors-clinicians.md)). Limits:
  Part B only (no pediatric / pure-commercial / cash); rows with ≤10 beneficiaries
  are excluded, so `billed: False` is weak; ~2-year lag; single year, so "stopped
  doing it" looks like "never"; Georgia has no all-payer claims database to widen
  it ([#14](https://github.com/wmespi/honest-healthcare/issues/14)).

## Procedures

- **Blue Value's file lists no facility's fee**, so its procedure rows show the doctor's fee alone.
  A procedure no doctor near the search is shown billing Medicare or Medicaid for, such as a rare variant, has no row on it, and children's tonsils and pregnancy care show only where Medicaid shows a doctor billing them; `make test-live` counts them.
- **A doctor's fee at a surgery center needs a group whose doctors CMS lists in its building**, since CMS's affiliation data lists hospitals only ([build.md](../integration/build.md)).
- **A hospital shows a procedure's doctor's fee only from a group in its building or one whose doctors for the service CMS affiliates with it**, so a hospital whose surgeons CMS doesn't affiliate with it still shows the facility's fee with the doctor's missing.
  A scan's reading at a hospital still needs a reading group in its building, since a reader is whoever reads there.
  An affiliation alone puts no hospital on the list, since it says nothing about the hospital's own fee or network.
- **A generic ambulatory surgery center's fee shows only where such a group works in it**, since its contract prices every code whether it does the procedure or not.
- **A surgery done only at a facility is often listed under the office's place of service alone**, and that rate is read as the doctor's fee where the file lists none for a facility.

## Hospital stays

- **Blue Value's file lists no hospital's price for a stay, and no hospital's own file names its plan**, so a stay shows no hospital on it, only the doctor's fee and anesthesia as the plan usually pays them.
- **Oscar's file prices a few MS-DRGs and none of the stays the screen offers**, so its networks price no stay.
- **Only the stay without complications is priced**; complications move it to another MS-DRG with another price, which the screen says.
- **A stay paid per day or as a percent of charges is said in words, with no total**, and CMS's typical length of stay per MS-DRG isn't shown yet.
- **Some plan amounts are left out**: a payer's own estimate (`derived`), a bundle, and an amount a hospital gives more than 25 DRGs, which is a default, not that stay's price ([integration/build.md](../integration/build.md)).
- **The doctor's fee for a stay is the plan's usual range, not the doctor's**, since neither Medicare nor Medicaid shows many doctors delivering babies (HHS hides Medicaid rows under 12 claims) and the files list these codes on nearly every roster.

## Quality

- **No public measure fits visits, checkups, urgent care, eye exams, counseling, therapy, lab tests, heart and lung tests, allergy care, X-rays, ultrasound or MRI**, so the screen says places aren't compared on quality there ([integration/measures.yaml](../integration/measures.yaml)).
  CMS's lab certification file is keyed by address, not NPI, so labs' accreditation isn't shown.
- **Measures are shown, not ranked**, since one rank across them would need a home-made score ([#191](https://github.com/wmespi/honest-healthcare/issues/191)).
- **A clinician's procedure count is for Medicare patients only**, and CMS's file gives its release date, not the period it covers.
- **A surgery center's measures show only where its NPI bills at one of our places**, and the hospital patient-experience star lands but shows nowhere until hospital stays have a family.

## Scale / performance

- **`make build` is a full rebuild, not incremental**, and is not auto-triggered:
  run it after each `make parse` batch or the find-care tables go stale. A missing build
  is a `503`, not a degraded path. Per-file partials → merge is a future refinement.

## Operational

- **Only `GET /api/health` says how fresh a network's prices are.** The screen doesn't
  show `prices_as_of` or a `stale` network yet ([build.md](../integration/build.md#the-find-care-tables)).
- **Large GA files** (multi-GB) are tractable thanks to the price/roster split; still
  parse individually and watch `du -sh data`.

## Visits, lab tests, therapy and counseling

- **None of them shows at a hospital.**
  Their families list no hospital bills, so a clinic, lab or urgent care in a hospital's building is left out, and so is the hospital's own fee for one.
- **An office visit is listed under a kind of doctor only where someone there names one.**
  A place whose clinicians are registered only as general nurse practitioners or physician assistants, and whose billing group names no kind either, such as a medical specialty clinic, is under no kind; `make build` lists the registrations that count as none ([integration/specialties.yaml](../integration/specialties.yaml)).
  A large system's practice can show under kinds its own doctors don't practice there, because its roster spans the system.
- **A specialty office can still be under primary care where nothing on file says it's one.**
  That is a nurse practitioner alone at a practice with no other doctors and no Georgia registration, such as an out-of-state infusion company, or at a large system's office where CMS lists no specialist, or a specialist registered in internal medicine who practices alone ([visit_kinds](../integration/inputs/visit_kinds.py)).
- **A checkup's evidence is the checkup codes themselves in Medicaid, or Medicare's wellness visit.**
  Medicare doesn't pay the checkup codes, so a practice shows when Medicare has a doctor of its billing a wellness visit or Medicaid shows one billing a checkup code.
  A child's checkup has only Medicaid's, so a practice that sees few Medicaid children doesn't show for one.
- **Blue Value prices most children's checkups only under Medicaid's screening modifier (EP).**
  Its largest rosters list the checkup codes with EP and no plain rate, and an exchange member's checkup isn't billed under Medicaid's program, so those practices don't show for one; `make coverage BY=service` counts what's left.
- **An eye exam is priced as the health plan's, under its specialist share.**
  A routine exam is often a vision benefit's, paid through a separate vision network whose rates aren't in the insurers' files.
  Most plans don't cover an adult's routine exam, and the build stops on a benefit any plan doesn't cover, so the screen says this in what could change the bill instead of showing that share.
- **A heart or lung test's share is the plan's for X-rays and diagnostic imaging.**
  Georgia's file has no benefit for them, and a plan may count one done at a visit as part of the visit instead.
  A test is priced all in, so a place whose plan prices a breathing test only as the test and its reading apart doesn't show for one.
- **Urgent care lists only the centers NPPES registers as urgent care.**
  It shows the rate for the urgent care place of service where a network's file has one, and the office rate where it doesn't.
  Oscar's urgent care centers bill under practices' NPIs, so its networks list none.
- **Oscar's counseling is priced in Optum's behavioral-health files**, which no target names, so its networks price little counseling.
- **A service billed by the unit is priced per unit**: most therapy codes are 15 minutes, and an allergy skin test is one allergen.
  A session or visit bills several, and the screen doesn't add them up, though the headline calls the unit's price the most you'd pay.
- **Allergy shots' share is the plan's for allergy testing.**
  Georgia's file has a benefit for allergy testing and none for shots, and a plan may count them under another, such as an office visit.
- **Counseling shows the rate with no modifier.**
  A rate a plan lists for a psychologist (`AH`), a clinical social worker (`AJ`) or a clinician by degree (`HO`, `HP`) alone is left out, so where a plan pays them less, a session with one costs less than shown.
- **A lab test's price is the test alone.**
  The blood draw is a service of its own, and the screen doesn't add the two.

## Imaging

- **Places neither geocoder can put on the map aren't shown.**
  Census can't place many addresses, a lot of them rural, and OpenStreetMap, asked next, knows only some of those buildings ([geocode.md](../ingestion/reference/geocode.md)).
  `places` leaves the rest out, prices there included, and `make build` saves them to `unlocated_places.parquet` and prints how many buildings each geocoder located.
- **A clinician is listed only where CMS lists them practicing.**
  When Doctors & Clinicians places any of a biller's doctors for a service at one of its places, the service shows at those places with those doctors, and nowhere else.
  The directory is self-reported, so a doctor missing from an address they do work at is missing from that place, and a biller's place with no listed doctor doesn't show the service.
- **A hospital's own billing ID can land as a practice** when its NPPES address is written
  differently from the hospital's beyond spelling, as "541 441 HISTORIC HWY N" is for "541
  HISTORIC HIGHWAY 441-NORTH", or when the hospital isn't in Hospital General Information.
  `make build` lists them.
- **Practices registered outside Georgia aren't listed.** The NPPES extract keeps an NPI only
  when its primary location is in Georgia, and `places` needs a location to show,
  so a billing ID registered elsewhere has no place. Most are teleradiology groups, which aren't
  places a patient goes, but some are: groups registered elsewhere with Georgia sites, whose
  secondary locations the extract keeps but whose name and specialty it doesn't, and in-network imaging
  centers just across the state line. A new NPI missing from the monthly NPPES snapshot drops
  out the same way. A reading group's fee can still be part of what a Georgia facility's scan
  costs, and `prices` leaves it out.
- **A hospital on the find-care list may not be in network itself.** `prices` lists a hospital
  when the groups reading scans in its building have rates, but Anthem's professional file
  prices those doctors, not the hospital, and the build doesn't check the hospital's own NPIs.
  The screen says the hospital's own network status isn't confirmed
  ([decided on #135](https://github.com/wmespi/honest-healthcare/issues/135#issuecomment-6646717812)).
- **The find-care provider list has only the clinicians Medicare or Medicaid shows billing.** A `prices`
  row lists a clinician only when Medicare's file or [Medicaid's](../ingestion/reference/medicaid.md) shows them billing that service for the
  row's billers, so one with few patients on either for it isn't listed (HHS hides Medicaid rows under 12 claims), and the CMS
  utilization limits under Provider ↔ procedure apply.
- **Medicaid doesn't say where a doctor billed**, so a practice only Medicaid shows doing a scan or a procedure shows just the doctor's part, such as the reading, never the whole service in its office.
  A pregnancy ultrasound is the exception, since away from a hospital it is billed all in ([integration/families.yaml](../integration/families.yaml)), so a radiology group Medicaid shows reading them can show the whole scan at its own address.
- **A doctor billing under their own NPI is listed only under a CMS group.** Anthem keys some
  group contracts on one doctor's NPI, so the doctor's own name would mislabel a whole group.
  The place takes the name of the group CMS lists the doctor under in Georgia (CMS Doctors &
  Clinicians), and away from a hospital a doctor with no Georgia group there has no place, even when
  they do run their own office.
  CMS lists few speech therapists, since most don't bill Medicare, so a network that contracts with them one by one, such as Alliant's or Oscar's, shows few places for speech therapy.
- **Blue Value has no open source for a hospital's fee.**
  Its file's institutional lines are all revenue codes, and no hospital's own file names a plan on its exchange network ([a hospital's own fee](../integration/build.md#a-facilitys-own-fee)).
  A hospital on that network shows the reading and Medicare's hospital outpatient rate as a rough guide ([opps.md](../ingestion/reference/opps.md)), and mammography has no Medicare rate.
- **Hospitals' own price files are read only under Anthem's and Ambetter's names** (`ingestion/etl/hospitals.yaml`), so an Alliant or Oscar network's hospital fee comes from the insurer's own file alone, and a hospital it doesn't price there shows none.
- **A hospital paid a percentage of its charges or a per diem shows no fee**, from either source, and a case rate in a hospital's own file is not read as a fee ([build.md](../integration/build.md#a-facilitys-own-fee)).
- **Some hosts refuse a non-browser client, so their hospitals have no price file:** Northside's asset host, `sghs.org` and `adventhealth.com` ([hospital-rates.md](../ingestion/etl/hospital-rates.md)).
- **Some hospitals' files can't be read, so `ingestion/etl/hospitals.yaml` leaves them out**: a dead link in the system's index (Taylor Regional, Effingham), a file that doesn't follow CMS's template (Bleckley, Elbert, Irwin, Jenkins), a spreadsheet (Early), a lookup site with no file (Upson), or one with no priced rows (Phoebe Worth).
  Psychiatric and federal hospitals aren't listed.
- **Wellstar's files name no Anthem exchange plan** outside MCG, and don't say what Ambetter's Plus and St. Joseph's Candler SELECT networks pay, so its hospitals have no fee from their own files on those.
- **Some locations in listed systems' indexes match no CCN in the hospital reference:** Emory Hospital Perry, Wellstar Windy Hill and NGMC Braselton ([hospital-rates.md](../ingestion/etl/hospital-rates.md)).
- **A hospital's own fee for a plan often differs from the plan file's** where both price a code, so a fee from the hospital's file (`source` `hospital`) is the hospital's word for it, not the plan's.
- **Some hospital billing NPIs with institutional rates in the Pathway network's file price no hospital's fee**, because they match no hospital's building, and the build prints them.
  Shepherd Center and Children's Healthcare of Atlanta at Hughes Spalding are not in the hospital reference.
  Wayne Memorial, Memorial Health University Medical Center, Polk Medical Center and Mountain Lakes Medical Center have a billing address that differs from the hospital reference's ([build.md](../integration/build.md#a-facilitys-own-fee)).
- **Which labels price a plan beyond its own is hand-written, and the order between them is a rule we chose.**
  A target's `shared_patterns` name the labels in its file that price the plan's members without its name, and the build shows a rate under one only where the plan's own label has none for the biller, service and bill ([parse.md](../ingestion/etl/parse.md#publishing-the-rates-by-network)).
  Nothing in the file states that order, and no hospital's own file lists a professional rate to test it against.
- **A place can have several rates for one scan.** When a billing ID sits under more
  than one fee schedule for the same scan, the file does not say which applies to a
  given patient ([price lines](../ingestion/etl/mrf-model.md#several-price-lines-for-one-provider-and-code)).
  The row shows the rate whose own roster has a doctor Medicare or Medicaid shows billing the scan.
  Where several rates still tie, it shows the highest and says to ask which applies; `make coverage` counts those rows.
- **The find-care list carries some non-imaging practices.** A group's price is
  attached to every clinician on its roster, so a practice with one Medicare- or Medicaid-billing
  imaging clinician (an orthopedic or primary care group, say) can appear beside the
  radiology groups.
- **Find-care cost sharing is the standard plan's.** `plans.deductible` and `cost_sharing`
  hold each plan's standard version (`-01`), in network. Someone with a cost-sharing
  reduction, on a version from `-02` to `-06`, has a lower deductible and pays less
  ([#152](https://github.com/wmespi/honest-healthcare/issues/152)).
- **The screen says what the member pays in words, not dollars.** It doesn't know how much
  of their deductible they've met, so a place shows their share as a sentence, such as "a
  $300 copay and then 50% of the rest", after the deductible, and no dollar figure.
