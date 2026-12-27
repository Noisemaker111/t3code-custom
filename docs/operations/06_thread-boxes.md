# Thread boxes

On a Linux server with an InstaBox key, each thread's agent, its shell, tools and git run in a cloud box of its own. T3, history and provider logins stay on the server. The code is in [`apps/server/src/instabox`](../../apps/server/src/instabox).

## What happens to a thread

- **Start.** T3 keeps three boxes set up and paused: one for the project used last, and two blank ones. A chat takes a box of its own project or a blank one, never one prepared for another project; a box prepared for an earlier project is replaced only at a quiet moment, not while chats are starting; if there is none it takes the next one being made. Of the chat files in its folder, a box gets only the Claude chat its thread continues. **Known gap:** the image still carries the git history of every project, because without it the first open of a large private project takes about four seconds longer. Typing in the composer wakes one. A thread that nobody typed for, such as one an agent starts, wakes its box as soon as it is asked for, and then the next one, since agents start several. A new thread takes it, and T3 makes a replacement in the background. A box that served one thread never serves another.
- **Work.** Folders have the same paths as on the server. Changes come back every 30 seconds, before each checkpoint, and before a run counts as finished. A run whose work could not be saved fails, and says so.
- **Pause.** A box pauses about three minutes after a turn. Opening the thread or typing in it wakes the box.
- **End.** Archiving or deleting a thread deletes its box once its work is saved. So do three days without use; the next message gets a new box.

A thread may also work in a folder that holds many projects. Its box shows all of them, but a project comes over only when something there first opens it. That open waits, then works or fails with the reason; it never shows an empty folder. A public project starts from GitHub, a private one comes from the server. From then on it is saved like any other folder. A search of the whole folder is refused with a message, as is a project the box has no room for. A folder that holds the server's own home is refused, because its sign-ins are in it. The box side is in [`BoxProjects.ts`](../../apps/server/src/instabox/BoxProjects.ts).

A box failure is an error in the thread. It never runs the agent on the server instead. If the same file changed on both sides, the box's version goes into the checkout and the server's is kept beside it; the log says where. Branches that both sides moved are kept under `refs/t3-box/`.

When the plan's disk is full, the box used longest ago whose work is saved is deleted to make room, and its thread gets a new one, with every checkout its agent made, when it returns. That happens ahead of need when no box is waiting; a box with unsaved work is never deleted for it. Installs and builds that git ignores stay on the machine that made them.

## Logins

Boxes get none. An agent's box receives only the variables listed by name for it in [`BoxConnection.ts`](../../apps/server/src/instabox/BoxConnection.ts); any other that T3 sets for the agent stays on the server, and the log names it. Local services on the server answer at the same loopback ports inside a box. The key file of the sign-in hub holds a pass made for that one box, which the server swaps for the real key and which ends when the box is deleted; the real key opens nothing from inside a box. Keys that settings need for outside sites are replaced with placeholders, and a gateway on the server swaps in the real key for that site only.

On GitHub a box may change only its thread's own repositories: the remotes of its folder, or of the projects it opened when it works in a folder of them. It may read those, public ones, and private ones that the project's build files name on GitHub's default branch. The gateway refuses other git and REST requests with the reason; the rules are in [`BoxGitHub.ts`](../../apps/server/src/instabox/BoxGitHub.ts).

A checkout that the agent makes in its box comes to the server marked (`t3.madeinbox` in its git config) and gives no box anything on GitHub, since the agent chose its remotes.

GraphQL names no repository in its address, and `gh` uses it for most of its commands. So it does not use the server's sign-in: the gateway sends it as a GitHub App, with a token GitHub limits to the box's own repositories that the App is installed on. The App is read from `~/.secrets/github-app.json` (`appId`, `installationId`, `slug`) and `~/.secrets/github-app.pem`, and the code is in [`BoxGitHubApp.ts`](../../apps/server/src/instabox/BoxGitHubApp.ts). The key and tokens stay on the server. Without the App, or with no own repository it is installed on, GraphQL is refused with the reason; it never falls back to the server's sign-in.

What this changes for `gh` in a box:

- What it creates or merges through GraphQL, such as a pull request, is by the App's bot account, and `@me` means the bot.
- GraphQL does not reach private repositories that the box may only read, because one token has one set of permissions for all its repositories. Git and REST still read them.
- A repository the App is not installed on, such as an upstream remote, is left out of the token.

Git and REST for own repositories still use the server's sign-in, limited by address as above.

Antigravity's Google sign-in works only where it was made, so `agy` itself runs on the server. The shells it finds run each command in the thread's box, with a save before and after. If the box or a save fails, the command fails; it never runs on the server.

## Cost

T3 reads what the plan includes and what has been used from InstaBox, and adds what has run since. When the included credit is nearly used up, new starts fail with a message, and running boxes save and pause. Set `T3CODE_INSTABOX_EXTRA_USD` to allow that many dollars a month beyond it; the default is 0. Boxes made ahead stop first, at 30% left.

## Settings

| Variable                         | Effect                                                                   |
| -------------------------------- | ------------------------------------------------------------------------ |
| `INSTABOX_API_KEY`               | The account key. It is also read from `~/.secrets/instabox-api-key.txt`. |
| `T3CODE_INSTABOX=0`              | Runs every agent on the server.                                          |
| `T3CODE_INSTABOX_EXTRA_USD`      | Monthly spend allowed past the included credit.                          |
| `T3CODE_INSTABOX_LINGER_SECONDS` | How long a box stays awake once its agent has exited. The default is 60. |

A thread's execution host `local` runs that thread on the server.

## Refreshing the image

New boxes start from the newest image, which holds the server's programs, settings and project history but no logins. The script looks for the server's logins by file name and by value, and does not save an image that holds one. Run this on the server after installing or updating a provider:

```sh
node scripts/box-snapshot.mjs
```

Boxes made ahead from an older image are replaced. Smaller changes to programs and settings reach every box without a new image.
