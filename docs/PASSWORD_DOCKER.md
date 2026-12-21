# Password and container acceptance

The service stores only an scrypt record in SQLite: KDF version and parameters,
random 16-byte-or-larger salt, derived value, password version, and changed time.
No password or Authorization value is written to database responses or application logs.

Before the first network-visible start, initialize credentials from an attached TTY while
the service is stopped: `npm run credentials -- initialize /absolute/data-dir`. The command
refuses non-TTY input, command-line secrets, a live instance lock, and an already initialized
database. For a lost password, stop all writers/service, audit that `instance.lock` is absent
and no process can access the volume, then run `npm run credentials -- reset /absolute/data-dir`;
reset atomically replaces only the password scrypt record, preserves the administrator name, increments
its version, and records a timestamped `reset` audit entry without storing a password or hash.

`POST /admin/password` requires HTTPS at the proxy, current Basic authorization, exact
`Origin`, and `Sec-Fetch-Site: same-origin`. It validates a 15-256 Unicode-code-point
password without NUL/C0/C1 controls, derives outside the write transaction, and changes
the row through an immediate transaction and password-version compare-and-swap. A stale
parallel request gets 409. Old Basic credentials fail immediately with a new 401 challenge.
Browsers do not expose a reliable remote way to clear their Basic credential cache; admin
HTML has `Cache-Control: no-store` and users must authenticate again with the new password.

For local non-production acceptance, create ownership once with
`docker compose -f compose.acceptance.yaml --profile init run --rm init-data`, then initialize
credentials from an attached TTY in a stopped container or an equivalent offline host mount,
then run `docker compose -f compose.acceptance.yaml config`. The init service is the only
short-lived root process and can only adjust the business data volume; the main application
uses the
only writable business volume at `/var/lib/video-up`, a read-only root filesystem, a bounded
`/tmp` tmpfs, fixed non-root UID/GID 10001, all Linux capabilities dropped, and
`no-new-privileges`. Docker's default seccomp profile remains in effect. Its healthcheck
only calls `/healthz`, without a secret.

Back up only after stopping all writers/service. Archive the single volume including SQLite,
WAL/SHM, files, and staging as one unit; protect the archive because it contains password
hashes and video data, but never plaintext passwords. To upgrade, stop, back up, replace the
image, start, then check health, public range requests, upload, and persisted data. To roll
back, stop, use the prior compatible image and restore the pre-upgrade volume backup when a
schema rollback is needed. Restore into a stopped empty volume, remove only a stale instance
lock after verifying no process is using it, then start and verify counts, downloads, and Range.
