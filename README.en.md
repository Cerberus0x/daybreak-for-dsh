[中文](README.md) · [English](README.en.md)

# Daybreak for DSH

> **Built by Cerberus0x** · Brings living interactive cards, an edge-docked companion panel, and cross-session REVERIE memory to every DeepSeek Harness conversation.

---

## Highlights

- **Turn dense Markdown into living interactive UI**: Comparisons, multi-option decisions, checklists, charts, and step-by-step plans render as clickable cards in real time as the reply streams—just click to keep the conversation moving.
- **Edge-docked companion panel**: Quietly syncs your current progress, to-dos, metrics, and countdowns along the edge of your screen. Switch freely between private chat tracking and shared project tracking, dock magnetically to three edges or float freely, and follow system light or dark themes automatically.
- **REVERIE cross-session memory**: A new long-term memory architecture that quietly distills your writing habits, preferences, and project conventions in the background—stored locally under private permissions and controlled by an independent switch.
- **Native DSH Go support**: The same `daybreak-for-dsh` package powers both Desktop/Web and DSH Go mobile across Android local engine, SSH, and Relay hosts—bringing native conversation cards, a live composer strip, Companion and REVERIE sheets, native Preferences, and quick message saving.

---

## Three Core Capabilities

### 1. Living Interactive Cards
- **Real-time streaming**: Cards and layouts grow live as the assistant responds, without waiting for a wall of text to finish.
- **Automatic math formatting**: Inline and block equations are detected and formatted cleanly for effortless reading.
- **Pre-render self-repair**: Common layout quirks are fixed automatically before cards appear on screen, preventing blank or broken visuals.

### 2. Edge-Docked Companion Panel
- **Persistent state across sessions**: Milestones, pending tasks, completed items, blockers, scores, and countdowns stay saved whenever you return to a chat.
- **Three record destinations**: Switch anytime between **This Chat**, **Project Shared**, and **REVERIE Memory Board**.
- **Adaptive styling**: Follows DeepSeek Harness light and dark themes automatically, with optional custom accent palettes, header covers, and quick footer action buttons.

### 3. REVERIE Long-Term Memory
- **Independent master switch**: Enable or pause REVERIE anytime without affecting **This Chat** or **Project Shared**.
- **Flexible model routing**: Pick any registered DSH model directly from a dropdown (no extra key required), or connect your own compatible endpoint and dedicated API key.
- **Local privacy by design**: Memory notes, consolidated summaries, and custom keys remain strictly on your machine in private storage and are never written to logs.

---

## Quick Start Guide

### 1. Switch destinations anytime from the panel header—never locked
**"Default destination for new chats"** in Settings only decides where *newly opened* conversations begin. During any chat, click the capsule pill at the top-left of the floating panel to switch freely:

| Destination | Best For | Roles & Permissions |
| --- | --- | --- |
| **This Chat** | One-off tasks, study sessions, games, or quick experiments | Isolated per conversation; always readable and editable |
| **Project Shared** | Ongoing work across multiple chats in the same folder | Shared progress and to-dos across project chats; your main assistant updates it while background subagents cannot overwrite it |
| **REVERIE Memory Board** | Personal preferences, working habits, and cross-project conventions | **Read-only by default** so casual chats never disturb curated long-term memories |

- When using built-in shared storage without automatic memory curation, click **"Allow This Chat to Edit"** in the menu whenever you want the assistant to record an update; switching away automatically restores read-only mode.
- Even if you switch destinations while the assistant is mid-reply, the in-flight turn will never miswrite into the newly selected board.

### 2. REVERIE works across all projects automatically—no matter which tab is open
Once **REVERIE Memory System** is enabled in Settings:
- **Even while your panel stays on "This Chat" or "Project Shared"**, REVERIE continues distilling preferences and project conventions across all chats in the background and weaves them into every turn.
- Switching the panel to **"REVERIE Memory Board"** simply lets you review what has been organized or trigger **"Organize REVERIE Memories Now"** manually—background memory works either way.

### 3. Drag, edge-snap & keyboard gestures
- **Expand & collapse**: Collapsed by default as a slim progress bar on the screen edge—**click to expand**, and click **"−"** or press **`Esc`** to collapse.
- **3-edge magnetic docking & free float**: Drag the top bar to the **left**, **right**, or **bottom** edge to snap into place, or release in the middle of the screen to float freely.
- **Keyboard fine-tuning**: Focus the drag grip on the top-left and press the **arrow keys (`↑` `↓` `←` `→`)** to nudge the panel cleanly.

### 4. Customize panel appearance & covers (optional)
Four built-in vector covers (**Night**, **Grid**, **Dusk**, **Aurora**) work out of the box with no extra plugins. You can also paste any image link in Settings and lock the title, palette, and cover so the assistant never alters them.

### 5. Native experience on DSH Go mobile
`daybreak-for-dsh` supports DSH Go natively across **Android local engine**, **SSH**, and **Relay** hosts:
- **Native conversation cards**: Structured comparisons, checklists, tables, and charts render directly in chat, while interactive card actions appear in the **Companion** sheet ready to tap.
- **Live composer strip & Companion sheet**: Check active progress above the input bar and switch between **This Chat** and **Project Shared** anytime.
- **REVERIE Memory sheet**: Browse **Overview**, **Memories**, and **Recent** tabs, filter saved sessions, trigger memory consolidation, or remove entries with confirmation.
- **Native Preferences & quick note saving**: Adjust switches and pick registered models right inside the plugin page, or choose **Save Note** from a message menu to capture key takeaways.

---

## Install, Upgrade & Uninstall

> Starting with `v0.3.1`, the package name is unified as `daybreak-for-dsh`. Running `./install.sh` automatically migrates a managed legacy `dsh-immersive-companion` entry in the same profile to `daybreak-for-dsh` atomically while preserving all existing settings, ledgers, and REVERIE memories under `$DSH_HOME/storages/immersive-companion/`.

### One-Step Desktop Install or Seamless Upgrade
```bash
./install.sh
```
Restart DeepSeek Harness (`⌘Q` and reopen) to activate **Daybreak for DSH**. Pass `--profile <name>` to target another profile or `--mode copy` for a standalone copy install.

### Install on DSH Go Mobile
Install `daybreak-for-dsh` from the DSH Go plugin market, or add a local checkout in the mobile terminal and restart the local engine:
```bash
dsh plugin --profile web add <plugin-dir>
```

### Uninstall
```bash
./install.sh --uninstall
```
Removes `daybreak-for-dsh` (and any managed legacy `dsh-immersive-companion` entry in the target profile) while keeping `$DSH_HOME/storages/immersive-companion/` untouched. Restart DeepSeek Harness to restore the previous state.

### Build & Verify Locally
```bash
npm run build
npm test
```

---

<p align="center">
  <strong>Daybreak for DSH</strong> · <strong>Built by Cerberus0x</strong>
</p>
