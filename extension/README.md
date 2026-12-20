# Browser extension

Holds what a site asks of your wallet, checks it with the same rules as noderune.com, and warns in a window of its own
before the wallet opens. Plain JavaScript: what is in this folder is what runs.

| File        | What it does                                                                    |
| ----------- | ------------------------------------------------------------------------------- |
| `page.js`   | Runs beside the site's scripts and stands between them and the wallets          |
| `bridge.js` | Passes requests from `page.js` to the worker, over a port the site never sees   |
| `worker.js` | Asks the API, decides, and opens the warning                                    |
| `logic.js`  | What to ask for which request, and how to read the answers. Tested on its own   |
| `warn.*`    | The warning. It belongs to the extension, so a site can't draw over or click it |

To try it: open `chrome://extensions`, switch on developer mode, choose "Load unpacked" and pick this folder.
