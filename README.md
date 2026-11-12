# Meet Recorder (Local)

A Chrome extension that records Google Meet calls straight to your computer. No account, no cloud, no uploads: everything stays in your browser and your Downloads folder.

## Features

- **Video + audio** (`.webm`) or **audio only** (`.mp3` or `.webm`)
- Records everyone in the call **plus your microphone**, mixed into one track
- Your mic is **silenced in the recording while you're muted in Meet**
- **Reminder card** when you open a meeting that isn't being recorded
- **One-key start/stop**: `Alt+R` (changeable)
- **Auto-stop** when you leave the call or close the tab
- Works on any Meet call, including ones hosted by other people
- Long calls are written to disk as they record, so memory use stays low
- Saved files show their length and are seekable

## Install

Not on the Chrome Web Store yet, so load it unpacked:

1. Download this repository (**Code → Download ZIP**, then unzip) or `git clone` it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the project folder (the one containing `manifest.json`).
4. Pin the extension: click the puzzle icon in the toolbar, then the pin next to **Meet Recorder**.
5. Optional: open the popup, choose **My microphone**, and click **Allow** if asked, so your own voice is recorded.

Requires Chrome 116 or newer.

## Usage

1. Open a Google Meet call. A **"Record this meeting?"** card appears.
2. Press **`Alt+R`** or click the extension icon. Recording starts and the icon shows a red timer.
3. Press **`Alt+R`** again, click **Stop & save** in the popup, or just leave the call.

Recordings are saved to **Downloads › MeetRecordings** as `<meeting title> <date>.webm` or `.mp3`.

### Changing the shortcut

Open `chrome://extensions/shortcuts` (or click **change** in the popup) and set any key combination for **Start / stop recording**. If the popup shows *"not set"*, another extension is using that key.

## Why one click or key press is needed

Chrome only lets an extension record a tab after you click its icon or press its shortcut on that page. Webpages can't fake those actions, which is what keeps sites from recording you secretly. That's why the extension reminds you instead of starting on its own.

## Settings

| Setting | What it does |
|---|---|
| Video + audio / Audio only | What to record |
| Format | For audio only: MP3 (smaller, plays everywhere) or WebM |
| My microphone | Mix your mic into the recording |
| Stop when I leave | Stop and save when you leave the call |
| Reminder in meetings | Show the "Record this meeting?" card |

## Permissions

| Permission | Why |
|---|---|
| `tabCapture`, `activeTab` | Record the Meet tab after you click the icon or press the shortcut |
| `offscreen` | Run the recorder in a hidden page so it keeps going in the background |
| `downloads` | Save the finished file to your Downloads folder |
| `storage` | Remember your settings |
| `tabs` | Notice when the call tab is closed or navigates away (auto-stop) |
| `meet.google.com` | Show the reminder card and detect joining and leaving calls |

No data leaves your computer.

## Project structure

```
manifest.json      Extension manifest (MV3)
background.js      Service worker: start/stop, badge, downloads, auto-stop, shortcut
offscreen.html/js  Hidden page that captures the tab + mic and records
pcm-worklet.js     Audio worklet feeding raw audio to the MP3 encoder
webm-duration.js   Adds duration to WebM files so they are seekable
content.js         Runs on Meet: reminder card, leave detection, mic mute state
popup.html/js      Toolbar popup
permission.html/js One-time microphone permission page
lib/lame.min.js    MP3 encoder (lamejs, see Third-party below)
icons/             Extension icons
```

## Limitations

- In-call detection reads Meet's page, so a Meet redesign can affect leave detection or mute syncing until updated. Leave detection looks for the English **Leave call** button label.
- The recording can't start without a click on the icon or the shortcut (see above).

## Legal

Recording laws differ by country and state, and many require **everyone's consent**. Meet does not show other participants that this extension is recording, so tell them before you record. You are responsible for how you use this tool.

## Third-party

- [lamejs](https://github.com/zhuker/lamejs) 1.2.1, the MP3 encoder in `lib/lame.min.js`, licensed under the **LGPL-3.0**. It is included unmodified.

## License

[MIT](LICENSE) for this extension's own code. `lib/lame.min.js` keeps its own LGPL-3.0 license.
