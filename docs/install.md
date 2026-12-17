# Install Kairos

**Kairos is alpha software.** These steps are used on the development Mac. Nobody has yet followed them on another Mac, so please [report](https://github.com/haelyra/Kairos-IDE/issues) anything that does not match.

| System | Can you install it today? |
|---|---|
| macOS 15 or later, Apple silicon | Yes, from source |
| macOS on Intel | Untested |
| Linux | Untested. The services and `kairos` command [run from source](#linux-untested). They have run in an Ubuntu 24.04 arm64 test machine. The desktop app [runs in development mode](#desktop-app-on-linux-experimental) on Ubuntu 24.04 x86_64, with no installer yet |
| Windows 11 | Untested. It [builds in part](#windows-11-untested), but cannot run agents yet |

## What you need

| Tool | Version | How to get it |
|---|---|---|
| A C compiler | current | macOS: `xcode-select --install`. Ubuntu: `sudo apt install build-essential`. Windows: [Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/) with the C++ workload |
| Git | current | Included with the macOS tools. Ubuntu: `sudo apt install git`. Windows: [git-scm.com](https://git-scm.com/downloads) |
| pnpm | 10 or later. It switches itself to the pinned 11.28.9 | [pnpm.io/installation](https://pnpm.io/installation) |
| Node.js | 24.22.2 | pnpm downloads it for this project |
| Rust | 1.99.1 | Install [rustup](https://rustup.rs). It downloads this version for the project |
| An agent CLI | one that you have signed in to | Claude Code, Codex, GitHub Copilot, Gemini, Antigravity or Kimi |
| Tailscale (optional) | current | Only for [using Kairos from your phone](phone.md) |

The first build downloads and compiles several GB.

## Install on a Mac

1. Get the code and build the app. Any version number works; use a higher one each time you update.
   ```sh
   git clone https://github.com/haelyra/Kairos-IDE.git
   cd Kairos-IDE
   pnpm install --frozen-lockfile
   pnpm --filter @kairos/desktop run package:mac --version 0.1.0
   ```
2. Open the result with `open apps/desktop/release/0.1.0`, then drag `Kairos.app` into Applications.
3. Open Kairos. It starts its two background services, `kairosd` (projects, tasks and agents) and `kairos-pty` (terminals), then shows a short walkthrough.

**If you copy the app to another Mac,** macOS blocks it, because it is not signed by a registered developer. If you trust the copy, clear the block with `xattr -dr com.apple.quarantine /Applications/Kairos.app`.

## The `kairos` command

The app includes a command line tool. To use it from any terminal, add this line to `~/.zshrc`, with the version you installed, and open a new terminal:

```sh
kairos() { "$HOME/Library/Application Support/Kairos/runtime/"0.1.0+*/bin/kairos "$@"; }
```

Try it with `kairos --help`. Change the version number after each update. The [command line guide](usage-cli.md) lists every command.

## Linux (untested)

Ubuntu 24.04 is the target. There is no desktop app or installer yet, so you run the service and the command line from source.

1. Install the tools above, then get the code and build it:
   ```sh
   git clone https://github.com/haelyra/Kairos-IDE.git
   cd Kairos-IDE
   pnpm install --frozen-lockfile
   pnpm run build
   cargo build --release --locked -p kairos-pty
   ```
2. Start the service and leave it running:
   ```sh
   KAIROS_PTY_BIN="$PWD/target/release/kairos-pty" \
     node_modules/.bin/node services/kairosd/dist/main.js --support ~/.local/share/kairos
   ```
3. In a second terminal, in the same folder, set up the command and create a project and a task:
   ```sh
   export KAIROS_SUPPORT=~/.local/share/kairos
   kairos() { "$PWD/node_modules/.bin/node" "$PWD/apps/cli/dist/main.js" "$@"; }
   kairos project create --name demo
   kairos project list
   kairos task create --project <project_id> --title "First task"
   ```

The [command line guide](usage-cli.md#quickstart) shows how to start an agent on the task. Agents run as plain terminals on Linux for now, so Kairos can't yet tell whether one is working or waiting. Kairos stops when you close the first terminal, because nothing starts it at login yet.

To update, stop the service, run `git pull`, then repeat steps 1 and 2 without the clone. To uninstall, stop it and delete the `Kairos-IDE` folder. Your data is in `~/.local/share/kairos`.

### Desktop app on Linux (experimental)

The workbench runs from source in Tauri's development mode. It has run on Ubuntu 24.04 x86_64 under X11. There is no installer, and the app does not start the service, so do steps 1 and 2 above first.

1. Install the libraries Tauri builds against:
   ```sh
   sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev librsvg2-dev
   ```
2. Make sure `pnpm` itself is on your `PATH`, because the dev command runs it. If you only use pnpm through Corepack, run `corepack enable pnpm` once.
3. With the service from step 2 running, start the app from a second terminal:
   ```sh
   cd Kairos-IDE/apps/desktop
   KAIROS_SUPPORT=~/.local/share/kairos CARGO_TARGET_DIR=~/.cache/kairos/cargo-target-tauri pnpm exec tauri dev
   ```
   The first run compiles the app, which takes a few minutes. `KAIROS_SUPPORT` must match the service's `--support` folder: the service then keeps its socket in that folder, and without it the app looks in `$XDG_RUNTIME_DIR/kairos` instead.

Closing the window leaves the service and your agents running. What does not work on Linux yet:

- **Starting the service.** If it is not running, the app reports that service units on this OS are not available yet.
- **Agent sign-in in the walkthrough.** It needs macOS. Sign in by running each agent's CLI once in a terminal.
- **Agent status.** As with the command line, agents run as plain terminals, so the app can't tell working from waiting.
- **Remote access fix buttons.** They open the Tailscale Mac app and its Mac download page.
- **Liquid Glass.** The window stays opaque.

## Windows 11 (untested)

Nothing here has run on a Windows computer. Install the tools above, then in PowerShell:

```powershell
git clone https://github.com/haelyra/Kairos-IDE.git
cd Kairos-IDE
pnpm install --frozen-lockfile
pnpm run build
```

This should build the interface and the service. **It stops there for now:** `kairos-pty`, the part that runs agent terminals, does not compile for Windows yet, so Kairos can't start agents. A Windows port and an install script are in progress.

## Update on a Mac

Let your agents finish and quit Kairos. Then, in the `Kairos-IDE` folder:

```sh
git pull
pnpm install --frozen-lockfile
pnpm --filter @kairos/desktop run package:mac --version 0.1.1
```

Replace the app in Applications with the new one from `apps/desktop/release/0.1.1`.

## Uninstall on a Mac

1. Close your agents and quit Kairos.
2. Stop and remove the background services:
   ```sh
   "$HOME/Library/Application Support/Kairos/runtime/"0.1.0+*/bin/kairos-services remove
   ```
3. Delete `Kairos.app`, and the `kairos` line in `~/.zshrc` if you added it.

Your projects, tasks and agent history stay in `~/Library/Application Support/Kairos`. Delete that folder only if you want them gone.

## Problems

| You see | Try |
|---|---|
| `cargo: command not found` | Open a new terminal after installing rustup |
| The build stops with "no space left" | Free several GB, then run the same command again |
| The app opens but cannot reach its service | Quit and reopen it, then read the logs in `~/Library/Application Support/Kairos/logs` |
| An agent does not start | Run its CLI once in a normal terminal and sign in there |
