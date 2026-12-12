# GhostChat — real-time LAN classroom chat

## Run it on Windows
1. Install Node.js (LTS) from https://nodejs.org if you don't have it.
2. Open the `ghostchat` folder, click the address bar, type `cmd`, press Enter.
3. Run:
       npm install
       npm start
4. The console prints:
       GhostChat running at http://localhost:3000
       LAN access : http://192.168.x.x:3000
5. Open the LAN address on your own computer, then share it with classmates.

## Connecting classmates
Everyone must be on the SAME Wi-Fi/LAN. If your LAN IP is 192.168.0.105, classmates open
`http://192.168.0.105:3000` in any browser (laptop or phone).

(To find your IP manually: run `ipconfig` and read "IPv4 Address" under your Wi-Fi adapter.)

## If classmates can't connect
- Windows Firewall: when Node.js asks, tick **Private networks** and Allow. If you missed it:
  Windows Security > Firewall > "Allow an app through firewall" > enable **Node.js JavaScript Runtime** (Private).
- Make sure your Wi-Fi network profile is **Private**, not Public.
- Some school/guest Wi-Fi networks block device-to-device traffic ("client isolation"). If so, use your phone's hotspot as the shared network.
- To use another port: `set PORT=4000 && npm start`.

## Notes
- Everything is kept in memory only; restarting the server clears all messages.
- Confessions store no author information at all.

## Admin panel
On the first screen click **🔐 Admin** (bottom of the card) and log in. Then join normally (name or anonymous) and a **🛡️ Admin** button appears in the header.

Default login: `admin` / `007sheam` (checked on the server only, never sent to browsers).
To change it without editing code (Windows cmd):

    set ADMIN_USER=teacher
    set ADMIN_PASS=my-new-password
    npm start

From the panel: lock/unlock chat, clear chat, clear confessions, send announcements, mute / kick / ban any user, unban. Hover any message or confession and press 🗑 to delete it.
Bans are by device address (IP) and are forgotten when the server restarts. You can't ban a device that shares your IP (for example a second browser on the host computer).
