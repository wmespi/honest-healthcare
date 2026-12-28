# `make parse`: MRF → Parquet

*Read this when working on the per-file stream transform - which files are downloaded, the parser, the Parquet writers, network attribution, the GA NPI filter, or the provider probe.*

Streams each MRF that [`targets.yaml`](targets.yaml) names once, gzipped or plain JSON by its first two bytes (`0x1f 0x8b`), whatever its name says, and writes Parquet named after the file (`GA_JBNKMED0001.parquet`) under its payer's folder, `data/raw/<payer>/`, whose rows carry its file ID ([discover.md](discover.md#a-files-id)).
`make parse` → `etl parse` (package `ingestion/etl/extraction`: selection `extraction.go`, parse record `record.go`, parser `stream.go`, probe `probe.go`, writers `partition.go`).
Needs this month's file list from `make discover`, and the NPPES and exchange-plans references (`make reference`).
Each payer is parsed in turn, and one that fails doesn't stop the others: parse exits non-zero when any did.

| Variable | Effect |
|---|---|
| `PAYER=name` | parse only this payer's targets, and publish only its rates (default every payer; Anthem for `FILE`) |
| `FILE=name[,name]` | parse these files from this payer's index this month now, bypassing target selection and the parse record (`-files`) |
| `TARGETS=path` | a different target-plan list (default [`targets.yaml`](targets.yaml)) |
| `TEST=1` | `data-test/` instead of `data/`, caps at 1 file |
| `LIMIT=n` | cap files processed |
| `FIXTURE=path` | parse a local `*.json.gz` or plain `*.json` instead of a file from the index |

CLI-only: `-all-npis`, `-min-groups n`, `-dry-run`, `-targets ""` (with `-files` or `-fixture` only: no probe network signal).
See `etl parse -h`.

## Target selection

A file is parsed because [`targets.yaml`](targets.yaml) names it, and nothing else is downloaded.
Every target names its `payer`, whose index lists its files.
The index links each target plan to many more files than the one that prices it, such as Anthem's out-of-state BlueCard shards, and none of those is downloaded.
A target names its files by the last part of their address (`GA_JBNKMED0001.json.gz`), the `name` column of `data/raw/<payer>/index_files.parquet` ([discover.md](discover.md)).
A name may hold `*`, for a file with a date in its name that changes monthly (`*_ambetter-ga_in-network.json`).
`PlanIDs` in `targets.go` reads `data/ingestion/reference/exchange_plans_ga.parquet` ([ingestion/reference/exchange-plans.md](../reference/exchange-plans.md)) for every plan ID on the target's exchange networks, and stops if the file is missing or a network has no plans.

Parse stops unless every name matches exactly one file in this month's index, and `index_file_plans.parquet` links that file to one of those plans.
The index lists a plan by its plan ID or by its 10-character product ID, the start of every plan ID under it, and either links.
So a mistyped name, a name mirrored on two hosts, a pattern that two months' files both fit, or a file that prices only a plan no longer sold can't slip through ([mrf-model.md](mrf-model.md#one-plan-one-contract)).
Several targets may name one file, such as one that prices several networks under different labels, and it is downloaded and streamed once per run.
Files are parsed in the order the targets name them.
`-files` bypasses selection and doesn't read the plan file.

When this month's file of a `*` name is parsed, the Parquet and parse record of any earlier file the same name matched are deleted, so a dated file doesn't pile up on disk every month.

## When parse downloads a file

Each file parse tries gets a parse record, `data/raw/<payer>/parses/<name>.parquet`: one row with its name and address, `status` (`parsed`, `skipped` or `failed`), `reason`, `updated_at` (the `Last-Modified` of the copy it read, which a record from before payers calls `anthem_updated_at`, still read), `rates_updated_at` (that of the copy whose Parquet is on disk, which a failed or skipped parse leaves as it was), `finished_at`, the download size, and the rows written and dropped.
For each named file, parse reads the record and:

- downloads the file when there's no record, or the record is for another address, because the same name at a new address is a new file;
- asks the payer's server (a HEAD request) when it's `parsed` or `skipped`, and downloads it again only if `Last-Modified` differs from `updated_at`, or the record has none;
- leaves a `failed` file alone, and says why, until someone has looked at it (Critical Rule 2).

Parse stops for a payer whose server doesn't answer, because it can't tell whether a parsed file is current.
A re-parse writes under the same name, so its Parquet replaces the old.
`skipped` is deliberately not `failed`: nothing went wrong, the file just isn't ours ([below](#the-provider-probe)).

A run the targets select ends with a banner of every file they name whose latest parse failed or was skipped, in this run or one before: its networks, why, and the copy its rates on disk are from, if any.
It still exits 0, because one file prices only its own networks, and the publish step prices the rest ([below](#publishing-the-rates-by-network)).

```bash
# what the last parse of each file made of it
docker compose exec ingestion python3 -c "import duckdb; duckdb.sql(\"FROM '/app/data/raw/anthem/parses/*.parquet'\").show()"
make parse FILE=GA_JBNKMED0001.json.gz              # retry a failed file, or re-parse one now (add PAYER=ambetter for its files)
```

`short read` and `stream truncated` in a `failed` reason are worth retrying; `corrupt gzip` and `malformed MRF` mean a bad file; a `write` or `finish the Parquet files` error is this machine's, such as no space left on device, so fix it and retry.
To stream a file the probe skips, run `docker compose exec ingestion go run . parse -files <name> -min-groups 0 -targets ""`.

## Publishing the rates by network

After the stream, `make parse` runs `ingestion/payer_rates.py`, which writes what integration reads for each payer its targets name, or the one `PAYER` names: `data/ingestion/payer_rates/<payer>/` `rates`, `rate_groups`, `rosters` and `networks`, keyed on Georgia's exchange network ID ([schema.md](../../docs/schema.md)).
Each payer is published from its own targets, raw Parquet and index link, and one whose step stops doesn't stop the others.
A target network's rates are the ones under its `network_patterns`, matched as the probe matches them, plus all the rates under its optional `shared_patterns`, other labels in the same file that price the plan's members without its name, in the one parsed file its target names that the index links to the network's plans.
Every rate says in `own_label` whether it is under the network's own labels, and the build uses one under a shared label only where the own labels have no rate for the biller, service and bill ([build.md](../../integration/build.md#the-find-care-tables)).
The step stops on a mistake in `targets.yaml` or the index: unless each network is one of Georgia's, with a plan and one target; its target names a file the index links to its plans; and one parsed file prices it ([mrf-model.md](mrf-model.md#one-plan-one-contract)).
A plan on the network that the index doesn't link to that file, by plan ID or product ID, isn't priced by it, so `networks` lists it in `unlinked_plans`, the banner names it, and the build doesn't offer it.
That happens at the turn of a plan year, when Georgia's plan file is ahead of the insurer's index.

A network no parsed file prices, such as one whose file failed its first parse, is left out with a warning instead, and `networks` marks it `missing`, or `stale` while its rates are from an earlier copy ([schema.md](../../docs/schema.md)); the step stops only when no network has rates.
The four files move into place together, so a failed check leaves the last ones, and the step runs even when nothing is downloaded, so a change to `targets.yaml` or Georgia's plans reaches the next build.

## Per-file steps

1. GET the file (or read `FIXTURE`), noting its `Last-Modified` and `Content-Length`, and stream it once via `streamMRF`, through gzip when its first two bytes are the gzip magic.
   A file that lists `in_network` before `provider_references` (Alliant's) can't be given its networks in one pass, so the download is dropped, the whole body is saved as received in its `.inflight/<name>/` folder (a `FIXTURE` is read where it is), and it is read twice: provider groups first (steps 2-4), then rates (step 5).
   The saved body is deleted whichever way the parse ends.
2. **Probe** at the close of `provider_references` (in a file that lists its rates first, at the end of the first pass) - cancel the request and record the file `skipped` if it isn't worth the rest of the download ([below](#the-provider-probe)).
3. Build `provider_group_id → network_name` from `provider_references[].network_name` and stamp it on every provider and price row - structured attribution, no string matching.
4. **GA NPI filter** (on when `data/ingestion/nppes/ga_providers.parquet` exists; `-all-npis` disables): keep a provider row only if its NPI is a Georgia NPPES NPI; a group with no GA NPI is dropped, and every price whose whole roster it was goes too. The parse record counts the dropped rows.
5. For each `negotiated_rate` block: bucket references by network, fingerprint each network-scoped roster (`hashGroupSet`, FNV-64a of sorted reference ids), write a roster's edges to `group_sets` the first time it is seen, and emit one `prices` row per `(network × price)` pointing at the `group_set_id`. Each code goes to `codes/`.
6. Move the Parquet into place and record the file `parsed`, or `failed` with the reason.

**Completeness gate (before step 6).** The JSON decoder stops at the closing brace, so it can't tell a whole file from one cut short.
The rest of the body is drained so gzip verifies CRC-32 + ISIZE (a plain file has no trailer) and the HTTP layer surfaces a short body, and bytes read are reconciled against `Content-Length`.
A truncated stream, a malformed entry, a document that never closes, or one with neither section (an error page served 200) is `failed`, not `parsed`.
So is a file whose Parquet can't be written or finished, such as on a full disk, so nothing short is moved into place.

While a parse runs the file is written under `<payer>/.inflight/<name>/` and promoted by atomic rename only on a clean stream, so the build never reads a half-written file.
A failed parse deletes the folder, so one left behind means a parse stopped part way: parse stops on it until someone looks at why and deletes it (Critical Rule 2).

Output layout: [../docs/schema.md](../../docs/schema.md). Open attribution gaps: [../docs/known-gaps.md](../../docs/known-gaps.md).

## The provider probe

The index links a plan to far more files than price it; the rest are national BlueCard-mirror shards, and streaming them to the end is a large download that ends in a rollback.
Anthem and Ambetter write `provider_references` *before* `in_network`, a small slice of a body that can run to gigabytes, so the parser judges the file there (`ingestion/etl/extraction/probe.go`):

| Signal | Fails when | Off when |
|---|---|---|
| **provider overlap** | fewer than `-min-groups` (default 1) groups survive the GA NPI filter | `-min-groups 0` |
| **network label** | no `provider_references[].network_name` matches a target's `network_patterns` | no target declares `network_patterns`, or `-targets ""` |

Failing either returns `errNoWantedProviders`; `parseRates` cancels the request and records the file `skipped`, with a reason starting `probe: no wanted providers`.
Nothing else is written.
A file that lists its rates first has already been downloaded to disk when the probe runs, so a skip saves the parse, not the transfer.

The network signal is the one that matters: a national shard **does** list Georgia NPIs, so overlap alone waves it through.
`network_patterns` is not a row filter - the probe decides only whether to download; a file that passes is written whole.
The probe applies however the file was selected, `-files` included.
A payer's probe reads only that payer's targets' patterns, and a label is matched whole unless it holds a `*`.

### End-of-run guard

`network_patterns` is hand-written, so a stale one fails quietly: a renamed network means the one file carrying the rates is `skipped` and the run exits 0 with nothing ingested.
After the file loop, a target-selected run with the network signal active checks its tally.
If ≥1 file was skipped on the network signal and none was parsed, it prints a banner naming the patterns, then **exits non-zero** if no file the targets name has Parquet on disk, or only **warns** if an earlier run left some (the build's rates are now stale).
`-files` re-parses and probes without `network_patterns` can't trip it.

## Known parser issues

- **No automatic retry.** A timeout / 5xx / short read / stall records the file `failed`, and it waits for `make parse FILE=`, its networks' rates `stale` or `missing` until then. `watchStall` aborts a body delivering zero bytes for `stallTimeout`; there is deliberately no total timeout (a multi-GB body streams for hours).
- **One parse at a time.** Nothing stops two parse runs from reading the same file at once.
- **First-file schema capture is fragile** (double JSON round-trip); an unusual *type* on a known field hard-fails the parse. Unknown extra fields are ignored.
