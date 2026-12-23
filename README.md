# Patangbaaz Online — Render (Singapore) Cloud Server

Real-time **Patangbaaz** server supporting **Festival Fights** (drop-in) and **Kite Royale** (round-based battle royale).

## 1. Deploy Free on Render (Singapore)
1. Upload this folder's files (`server.js`, `index.html`, `package.json`, `render.yaml`) to a GitHub repository.
2. On [Render](https://render.com), click **New → Web Service** and connect that repository.
3. Choose:
   - **Region:** `Singapore` (lowest latency near India)
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
   - **Health Check Path:** `/health`
   - **Instance Type:** `Free`
4. Click **Deploy Web Service**. Wait ~1 minute until it says **Live**.
5. Share your `https://<your-app>.onrender.com` link (or direct invite `https://<your-app>.onrender.com/?room=JAIPUR`) with friends!

*Tip:* Render Free sleeps after 15 minutes with no traffic and wakes up in ~30–60 seconds when opened.

## 2. Run Locally (LAN / Wi-Fi)
Requires **Node.js 18+**:

```bash
npm install
npm start
```

Open `http://localhost:8080` (or `http://<YOUR_LAN_IP>:8080` on the same Wi-Fi).
