# Password and container acceptance

The service stores only an scrypt record in SQLite: KDF version and parameters,
random 16-byte-or-larger salt, derived value, password version, and changed time.
No password or Authorization value is written to database responses or application logs.

Before the first network-visible start, initialize credentials from an attached TTY while
the service is stopped: `npm run credentials -- initialize /absolute/data-dir`. The command
refuses non-TTY input, command-line secrets, a live instance lock, and an already initialized
database. For a lost password, stop all writers/service, audit that `instance.lock` is absent
and no process can access the volume, then run `npm run credentials -- reset /absolute/data-dir`;
reset atomically replaces the credential scrypt record while preserving the administrator name, increments
its version, and records the change time without storing a password in SQLite or logs.

`POST /admin/password` requires HTTPS at the proxy, current Basic authorization, exact
`Origin`, and `Sec-Fetch-Site: same-origin`. It validates a 15-256 Unicode-code-point
password without NUL/C0/C1 controls, derives outside the write transaction, and changes
the row through an immediate transaction and password-version compare-and-swap. A stale
parallel request gets 409. Old Basic credentials fail immediately with a new 401 challenge.
Browsers do not expose a reliable remote way to clear their Basic credential cache; admin
HTML has `Cache-Control: no-store` and users must authenticate again with the new password.

For local non-production acceptance, create or safely repeat volume ownership setup by running
`docker compose -f compose.acceptance.yaml --profile init run --rm init-data` twice against the
same named `video-up-data` volume, then initialize
credentials from an attached TTY in a stopped container or an equivalent offline host mount,
then run `docker compose -f compose.acceptance.yaml config`. The init service is the only
short-lived root process, has only `CHOWN`, and only creates/chowns/chmods the fixed
`/var/lib/video-up-volume/data` child. It deliberately does not recurse: the named-volume root
stays root-owned and traversable, so a repeat does not need `DAC_OVERRIDE` after the application
has made the child mode 0700. On repeat it changes ownership of that known child back to root,
sets mode 0700 while root owns it, then returns it to UID/GID 10001. The main application uses the only writable business volume at
`/var/lib/video-up-volume`, with `DATA_DIR=/var/lib/video-up-volume/data`, a read-only root filesystem, a bounded
`/tmp` tmpfs, fixed non-root UID/GID 10001, all Linux capabilities dropped, and
`no-new-privileges`. Docker's default seccomp profile remains in effect. `/healthz` is
process liveness only; Docker healthcheck calls `/readyz`, which performs a SQLite read and
returns 503 when storage is unavailable, without a secret.

The native/systemd path is technically forced to `LISTEN_MODE=loopback`, binding `127.0.0.1`:
the unit uses `server-native.js`, which overrides topology after importing its environment file.
Only the reviewed image and Compose application set the
narrow `LISTEN_MODE=container` enum, which binds `0.0.0.0` for container-network access.
That exception does not provide TLS: Compose must retain `127.0.0.1:3000:3000` and Nginx
must remain the HTTPS/HSTS entrypoint. Never use a public `ports` mapping or `docker run -p
3000:3000`; an operator can deliberately override port mappings or environment, which is
outside the application's threat boundary. Check the resolved Compose file, `docker port`,
and `ss -ltnp` before accepting a deployment.

Back up only after stopping all writers/service. Archive the single volume including SQLite,
WAL/SHM, files, and staging as one unit; protect the archive because it contains password
hashes and video data, but never plaintext passwords. To upgrade, stop, back up, replace the
image, start, then check health, public range requests, upload, and persisted data. To roll
back, stop, use the prior compatible image and restore the pre-upgrade volume backup when a
schema rollback is needed. Restore into a stopped empty volume, remove only a stale instance
lock after verifying no process is using it, then start and verify counts, downloads, and Range.
