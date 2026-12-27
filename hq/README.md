# hq

One T3 thread (the HQ thread) launches workers into other projects, hears when they stop, scores their work and says what is true now. This folder is the program behind it: the native `hq` command (`blood-hq/`, written in Blood) and the reports it runs (`tools/`, Bun). The ledger, plans and scorer list are not here; they stay in a private folder that each machine's settings name.

## Commands

`hq --help` lists them. The ones typed by hand:

- `hq status [word]`: every machine, load, unsettled threads' latest progress, slow commands, what needs HQ and the failing families.
- `hq workers`: who owns which failing family.
- `hq tools [word]`: every command and tool script we own, described from its own header.
- `hq why-stopped [hours] [--samples]`: what each ended worker turn was doing and what started it again.
- `hq strays`: threads started or typed in outside HQ, and whether ownership is whole.
- `hq jon-words <sync|show|replay|link>`: the words typed for one ask, word for word, kept in `~/.cache/hq/jon-words/` only.
- `hq hooks-check`: the installed hooks' answers and CPU budget, on the PC that has them.

## Settings

`~/.config/hq/config.json` (`HQ_CONFIG` names another file). A leading `~/` is the machine's home.

| Key | What it is |
|---|---|
| `root` | The HQ folder T3 knows as the HQ project: ledger, `scorers.json`, hooks. Default `~/Projects/hq`. |
| `program` | This folder as installed from trunk: `tools/`, and the trunk copy of `scorers.json`. Default: `root`. |
| `hosts` | JSON list of machines: `{"hosts":[{"name","platform","hostname","user","ssh","role"}]}`. |
| `toolsRepo` | The repo whose `tools/` every machine shares, for `hq tools`. |
| `applets` | Name of that repo's one binary that serves several commands, if it has one. |
| `install` | Command (a list) that installs `hq` from trunk here and on the servers. A worker's stop runs it on Windows. |
| `devloop` | What `tools/devloop-score.ts` measures: `owner`, `repos` (`{repo, github?, workflow?}`), `trunks`, `wholePieces`, `promptPolicy`, `machines` (`{id, name, until?}`). |

## Scores

`scorers.json` names each product's locked scorer: the T3 projects it covers, the folder it runs in and its command (`"run": null` means there is none yet). A scorer prints as its last line `{"matched":47,"total":300,"features":[{"id":"taming.knockout","pass":true}]}`; a feature's family is its `family`, else its id up to the last dot. 60 s is the cut-off. `pack` lists the recordings and scorer on that trunk, and `hq` keeps their git content ids with every reading: when they change, scores are not compared. A score reads `scored` until a worker that built neither the pack nor the product is recorded in the entry's `audit`. At 95% of its pack or more a product is flagged `GROW PACK`.

`hq owners --assign <threadId> --family "<product>/<family>[,...]"` gives a worker its failing families. When its turn ends and one still fails, `hq` sends it back without waking HQ; three sends back without a gain go to HQ. What is going wrong (stuck, unread, rig, going nowhere, parked, idle with work, no owner, T3 not live) is listed by `hq status` from facts only (`blood-hq/src/trouble.blood`).

## Checks

`cd blood-hq && blood pkg fetch && blood test`, and `node --test tools/strays.test.mjs`. The repo's check runs both when this folder changes.
