# CopyPaste

Share text and images between devices with a short code. No login, nothing to install.
Paste, get a code, enter it on another device or scan the QR. Codes auto-expire.

## Features

- **Quick paste** — 4-character code, lasts 15 minutes.
- **Images** — paste, drop or pick up to 6 per code (PNG, JPEG, WebP, GIF, 5 MB each). Compressed in the browser, deleted with the code.
- **Session** — 5-character code, live sync across devices (text and image), lasts 1 hour.
- **QR handoff** — scan to open pre-filled; retrieved text auto-copies.
- Codes list with live countdowns. Dark/light. Mobile-ready.

## Develop

Needs [Bun](https://bun.sh) and a free [Convex](https://convex.dev) account.

```bash
bun install
bun run dev   # Convex + Vite; first run links a project and writes .env.local
```

## Scripts

- `dev` — Convex + Vite together
- `build` — production build to `dist/`
- `preview` — serve the build
- `test` — code-generation and image-sizing self-checks

## Stack

Convex (reactive backend) + vanilla JS + Vite. No framework.

## Notes

Codes are semi-secret and short-lived; treat pastes as ephemeral, not private storage.

## License

[MIT](LICENSE)
