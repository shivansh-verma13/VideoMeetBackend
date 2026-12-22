# VideoMeet backend

Accounts, call signalling and meeting records for [VideoMeet](https://github.com/shivansh-verma13/Video-Meet).

**Live site: [videomeeet.netlify.app](https://videomeeet.netlify.app/screening)**

## What is in here

| Path | Contents |
|---|---|
| `public-auth/` | The current service: accounts, one-to-one call signalling, call links, captions consent, saved history and recap drafts |
| `index.js` | The original open signalling server. It has no sign-in and allows any origin, so don't expose it publicly |

## Run it on your computer

Needs Node.js 22.13 or later.

```sh
cd public-auth
npm ci
node release/start-local.js
```

It listens only on `127.0.0.1:5055` and serves the API. To serve the app too, build the frontend and set `VIDEOMEET_UI_DIR` to its `vite-build` folder. `node release/start-local.js --help` lists every setting.

In local mode, call links, kept caption lines and recap drafts live in memory and are lost when the server stops. Accounts are saved in SQLite under `.videomeet-local` in your home folder.

## Test

```sh
cd public-auth
npm test
```

Tests that need a real MongoDB are skipped unless `VIDEOMEET_TEST_MONGODB_URI` points to a disposable database.

## Rules the service keeps

- Calls are one-to-one.
- Captions need both people to agree, and either can withdraw.
- A recap is a draft until its owner approves it.

## Hosted deployment

The public account service is described in [RENDER_PUBLIC_AUTH.md](public-auth/release/RENDER_PUBLIC_AUTH.md), with launch conditions in [PUBLIC_LAUNCH.md](public-auth/PUBLIC_LAUNCH.md). The live site has one-to-one calling, captions and saved history switched on as a pilot. Call links, recap drafts and the local mode are not enabled in the hosted setup. Keep secrets in the host's settings, never in the repository.

## More detail

- [Call links and signalling](public-auth/CALL-ROOMS.md)
- [Frontend contract](public-auth/FRONTEND-CONTRACT.md)
- [Recap API](public-auth/meeting-ai/RECAP-API.md)

## Contributing

`master` is protected: open a pull request and wait for the `verify-public-auth` check.