# Thread boxes

On a Linux server with an InstaBox key, each thread's agent, its shell, tools and git run in a cloud box of its own. T3, history and provider logins stay on the server. The sidebar and the chat show the box's own name, such as `instabox-8601b34c` (the machine `t3-8601b34c-…` at InstaBox), or `instabox` while a thread has no box. The code is in [`apps/server/src/instabox`](../../apps/server/src/instabox).

## What happens to a thread

- **Start.** T3 keeps three boxes set up and paused: one for the project used last, and two blank ones. A chat takes a box of its own project or a blank one, never one prepared for another project; a box prepared for an earlier project is replaced only at a quiet moment, not while chats are starting; if there is none it takes the next one being made. Of the chat files in its folder, a box gets only the Claude chat its thread continues. **Known gap:** the image still carries the git history of every project, because without it the first open of a large private project takes about four seconds longer. Typing in the composer wakes one. A thread that nobody typed for, such as one an agent starts, wakes its box as soon as it is asked for, and then the next one, since agents start several. A new thread takes it, and T3 makes a replacement in the background. A box that served one thread never serves another.
- **Work.** Folders have the same paths as on the server. Changes come back within 30 seconds, before each checkpoint, and before a run counts as finished. A run whose work could not be saved fails, and says so. A server that stops, as for an update, lets copies that are running end first, for up to 20 seconds. A program in the box tells the server when something there changed, so a box where nothing did costs no look. What changes on the server while an agent runs goes over with the box's next change, or with the next turn. A box that works in a folder of many projects cannot say what changed, so it is looked at every 30 seconds.
- **Disk.** A box has a disk of about 20 GB. With less than 2 GB free, T3 tells the working agent once, at its next step, to delete what it no longer needs. 512 MB is set aside in the box (`~/.t3box/reserve`): when a save finds the disk full, T3 gives that up, removes what rebuilds itself (`compute clean --apply` and npm's cache) and saves again. If that is still not enough the turn fails, and the chat gets a message to free space and goes on. Until then the work is in the box. **Known gap:** a box that works in a folder of many projects gets no early warning and sets nothing aside.
- **Pause.** A box pauses about three minutes after a turn. Opening the thread or typing in it wakes the box.
- **Wait.** A chat holds no box only to wait. When all its agent still runs in the background waits for a GitHub run or pull request, or for a time, T3 takes the wait over, ends the agent, and wakes the chat with how it ended. Claude is refused such a wait in the middle of its turn and told to put it in the background. The commands T3 understands are in [`outsideWait.ts`](../../apps/server/src/instabox/outsideWait.ts); any other keeps its box. A command that fetches a branch until somebody else's work is on it is refused, because T3 cannot tell when that is: the chat waits for the pull request by number, or asks the other chat to message it. A chat that delegated work and ended its turn leaves its box, and the result wakes it; the delegated chat leaves its own box as soon as it is done, also when the result has not been taken yet. The waits are in `outside-waits.json`, so a restart keeps them. **Known gap:** this is for Claude only, and a recurring timer (`/loop`, cron) still keeps the box.
- **End.** Archiving or deleting a thread deletes its box once its work is saved. So do three days without use; the next message gets a new box.

A thread may also work in a folder that holds many projects. Its box shows all of them, but a project comes over only when something there first opens it. That open waits, then works or fails with the reason; it never shows an empty folder. A public project starts from GitHub, a private one comes from the server. From then on it is saved like any other folder. A search of the whole folder is refused with a message, as is a project the box has no room for. A folder that holds the server's own home is refused, because its sign-ins are in it. The box side is in [`BoxProjects.ts`](../../apps/server/src/instabox/BoxProjects.ts).

When the connection to a box drops, or the box runs out of memory and stops the agent, the thread says so and goes on by itself, as after a restart of T3: it reconnects, or gets a new box if that one is gone, and continues the same session. The same goes for an agent that ends with code 255, which is ssh's own, and for a box that could not be reached or did not start in three minutes. Messages that waited are delivered after that. Three such drops within five minutes stop it, as does switching off **Continue threads after restarts**. The log line `The connection to a thread's box was lost` holds what ssh said and whether the box still ran. An agent that ends with an error of its own fails its run.

A command that runs in a box (a download, a build, a test) outlives a restart of T3 and a lost connection, in the foreground or not. [`BoxKeeper.ts`](../../apps/server/src/instabox/BoxKeeper.ts) stays beside each Claude, Codex and OpenCode agent there: when the connection ends while commands run, it freezes the agent, so that they keep their parent and somebody reads their output, and writes how each ended to `~/.t3box/jobs`. After two hours it stops them. The box is kept until then. The agent that continues is told which commands still run and which ended meanwhile, so that it does not start them again; the end of the others comes as a message ([`BoxJobs.ts`](../../apps/server/src/instabox/BoxJobs.ts)). Stopping, archiving or deleting the thread ends them. **Known gaps:** what Gemini (`agy`) runs still ends, because that agent lives on the server, and so does whatever needs the server itself, such as a fetch from GitHub while T3 is away. An agent started by a T3 from before this has no keeper.

A box that cannot be had is an error in the thread. It never runs the agent on the server instead. If the same file changed on both sides, the box's version goes into the checkout and the server's is kept beside it; the log says where. Branches that both sides moved are kept under `refs/t3-box/`, also when the other side moved one during the save. Of `refs/remotes/` and tags, the server keeps its own when a fetch or another box moved one meanwhile.

When the plan's disk is full, a box that a thread was given and no agent began in is deleted to make room; without one, the box used longest ago is saved and deleted. Its thread gets a new one, with every checkout its agent made, when it returns. A box InstaBox no longer has is taken off its thread, unless it held unsaved work. An idle box that cannot go is named, with the reason, to the threads that wait. A box from before boxes had images goes the same way; what was in its work folder is kept as `old-box.tar.gz` in the thread's folder under `boxes/threads`. Boxes made ahead never take a thread's place: with the plan full, none are made. Every thread without a box stands in one line, shown as `waiting for a box`, and starts by itself. Until its agent starts, the tools that agents read threads with say what it waits for: a free box and its number in the line, its box to wake, or its folder to be copied. Stopped in the line, or cut off there by a restart, it has its old place again if it comes back within five minutes. Threads that a person wrote in during the past day come first, also if they wrote while it waited; then the helpers of a thread that has a box, which it keeps until they are done; then the others, first come first served. An idle box that cannot be saved is kept and tried again ten minutes later; what the waiting threads wait for then names it and says why. One whose saving takes longer than 90 seconds goes on being saved while the line looks further. When no idle box can make room, the log says `No idle box could make room` with the reason for each. A message that a chat or `t3 thread send` sends does not count as a person's. When a new box comes to nothing, it is deleted and its thread keeps its place; after three of them the thread is told. While its folder is copied, the box is asked twice a minute whether it still answers, and the log says `A folder is still being copied into its box` with the programs that run; a box that stopped answering is let go and the start begins again by itself, at most three times. InstaBox may not find a box that runs, so one counts as gone after five looks; the log then says `A thread's box is gone, so it gets another`. While a thread waits because every box is in use, an agent whose turn ended leaves its box after about five seconds instead of two minutes. A box that is awake for someone who has its thread open is kept; a paused one goes last. The box of a thread whose turn has not ended is not given away while its agent starts, or continues after a restart or a lost connection, for up to five minutes.

A thread that a person writes in may take one box past the plan's disk when no other can go and approved extra money is left. That disk, about $0.002 an hour, comes out of the same money. No other thread gets a box until all of them fit the plan again. Installs and builds that git ignores stay on the machine that made them.

## Logins

Boxes get none. An agent's box receives only the variables listed by name for it in [`BoxConnection.ts`](../../apps/server/src/instabox/BoxConnection.ts); any other that T3 sets for the agent stays on the server, and the log names it. Local services on the server answer at the same loopback ports inside a box. The key file of the sign-in hub holds a pass made for that one box, which the server swaps for the real key and which ends when the box is deleted; the real key opens nothing from inside a box. Keys that settings need for outside sites are replaced with placeholders, and a gateway on the server swaps in the real key for that site only.

On GitHub a box may change only its thread's own repositories: the remotes of its folder, or of the projects it opened when it works in a folder of them. It may read those, public ones, and private ones that the project's build files name on GitHub's default branch. So a project that needs another private repository, such as one holding its recorded test packs, names its URL in a build file (a `package.json` key will do) and merges that; boxes that have not yet used the project read the new list. The gateway refuses other git and REST requests with the reason; the rules are in [`BoxGitHub.ts`](../../apps/server/src/instabox/BoxGitHub.ts).

For a designated host thread (such as an HQ thread) that needs git `fetch` and `push` across other registered, owner-matched T3 projects, create `~/.t3/userdata/cross-project-git.json` on the host ([`CrossProjectGit.ts`](../../apps/server/src/instabox/CrossProjectGit.ts)):

```json
{
  "grants": [
    {
      "threadId": "<trusted host T3 thread ID>",
      "owners": ["<github owner login>"],
      "until": "2027-01-31T00:00:00Z"
    }
  ]
}
```

It is default-off when absent or invalid, and read on each check so removing the file, removing the grant, or moving `until` into the past revokes access immediately. The grant applies only to `github.com` git fetch/push transport for active, registered T3 projects whose canonical repository identity belongs to a listed owner; REST API mutations, release asset uploads, LFS, and `/files/` stay unchanged. Ordinary worker threads and reassigned boxes do not inherit the grant.

Files a project needs that may not go on GitHub, such as a game's own art, stay on the server in `~/private-files/<owner>/<name>`, in small letters. A box that may read that repository reads them at `$HTTPS_PROXY/files/<owner>/<name>/`, any range of them, and cannot change them; `rclone mount` shows them as a folder without copying them. The code is in [`BoxFiles.ts`](../../apps/server/src/instabox/BoxFiles.ts).

What `gh` asks about runs, checks and pull requests never leaves with the server's own GitHub sign-in: the one watcher ([`GitHubWatcher.ts`](../../apps/server/src/github/GitHubWatcher.ts)) answers it with a read-only GitHub App's token, for boxes, for agents on the server and, over the link, for agents on linked machines. Its key files are `~/.secrets/github-app.json` and `~/.secrets/github-app.pem`.

**Known gap:** GraphQL is not limited yet. `gh` uses it for most of its commands, and a GraphQL request does not name a repository in its address, so through it a box can still read and change every repository this server's GitHub sign-in can.

Antigravity's Google sign-in works only where it was made, so `agy` itself runs on the server. The shells it finds run each command in the thread's box, with a save before and after. If the box or a save fails, the command fails; it never runs on the server.

## Cost

T3 reads what the plan includes, the credit bought on top of it and what has been used from InstaBox, and adds what has run since, with any disk past the plan. When that credit is nearly used up, new starts fail with a message, and running boxes save and pause. Set `T3CODE_INSTABOX_EXTRA_USD` to allow that many dollars a month beyond it; the default is 0. Boxes made ahead stop first, at 30% left.

## Boxes on a server of our own

`~/.t3/userdata/own-boxes.json` lends T3 another server until a set time; its boxes are taken before InstaBox's and cost nothing. They are Docker containers of 4 cores and 8 GB from an image filled like InstaBox's, and T3 uses them the same way ([`OwnBoxes.ts`](../../apps/server/src/instabox/OwnBoxes.ts)). The file is read at each use:

```json
{
  "ssh": "<ssh host alias>",
  "address": "<its address>",
  "image": "t3box",
  "slots": 8,
  "cores": 12,
  "until": "2026-12-28T22:00:00Z"
}
```

After `until` no thread uses them. A thread that is working there then goes on in one of InstaBox's, from its last save; restart T3 shortly before, with `until` moved to now, and nothing since that save is lost.

## Settings

| Variable                         | Effect                                                                   |
| -------------------------------- | ------------------------------------------------------------------------ |
| `INSTABOX_API_KEY`               | The account key. It is also read from `~/.secrets/instabox-api-key.txt`. |
| `T3CODE_INSTABOX=0`              | Runs every agent on the server.                                          |
| `T3CODE_INSTABOX_EXTRA_USD`      | Monthly spend allowed past the included credit.                          |
| `T3CODE_INSTABOX_EXTRA_UNTIL`    | Date after which that extra spend stops; without it, it returns monthly. |
| `T3CODE_INSTABOX_LINGER_SECONDS` | How long a box stays awake once its agent has exited. The default is 60. |

A thread's execution host `local` runs that thread on the server.

## Refreshing the image

New boxes start from the newest image, which holds the server's programs, settings and project history but no logins. The script looks for the server's logins by file name and by value, and does not save an image that holds one. Run this on the server after installing or updating a provider:

```sh
node scripts/box-snapshot.mjs
```

Boxes made ahead from an older image are replaced. Smaller changes to programs and settings reach every box without a new image: settings and the `blood` launcher at the next save, other programs (including a newly installed Blood toolchain) when the box connects. The refresh also builds and runs a small program against Blood's standard library in the image, so a compiler without its std-store is never saved. A login shell finds the same programs as any other, because the box's `~/.profile` puts back the PATH that the image's own profile replaces.
