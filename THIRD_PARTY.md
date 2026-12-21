# Dependencies and references

Direct dependencies are pinned in package.json; exact transitive versions and registry integrity values are in package-lock.json. Their upstream copyright and license files remain in installed packages. This repository does not vendor external project code.

|Dependency|Version|License|Source|
|---|---|---|---|
|Express|5.3.0|MIT|https://github.com/expressjs/express|
|busboy|1.6.0|MIT|https://github.com/mscdex/busboy|
|better-sqlite3|13.2.0|MIT|https://github.com/WiseLibs/better-sqlite3|

Design research only, no copied implementation:

- Fireshare (GPL-3.0): https://github.com/fireshare-app/fireshare/tree/3e08e9de23e081bba8ad45f3d2127b7474542c8c — temporary-file publication, abandoned-upload cleanup, SQLite persistence and deployment data separation. Full application and transcoding stack not adopted.
- File Browser (Apache-2.0): https://github.com/filebrowser/filebrowser/tree/833d908884d5c801f30f5c098d7977177eb3a36b — delegate HTTP range serving to a mature HTTP library. Archived; not adopted as application base.
- MediaCMS (AGPL-3.0): https://github.com/mediacms-io/mediacms/tree/bc09f24a3bd327d0750ee31f7ca8f061a1298669 — original-download and deployment checklist reference only; multi-service/transcoding system not adopted.

This project has no chosen distribution license yet; dependency licenses do not automatically license original project code. The owner should choose one before public redistribution.
