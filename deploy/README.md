# Linux deployment

## Prepare

The pilot VM is named `ctd-extractor`. The hostname decision is settled and the DNS change is pending. Add an `extractor` A record on a domain you can manage, using the VM's current reserved external IPv4 address from Compute Engine. Continue the setup wizard with the full hostname once it resolves to that address.

Use a Linux x64 VPS with .NET 10 ASP.NET Core Runtime, Caddy, `poppler-utils`, `tesseract-ocr`, and `tesseract-ocr-eng`. The steps below assume the system package installs .NET at `/usr/bin/dotnet`. Confirm with `dotnet --list-runtimes`. Point an A record for the extractor hostname at the VPS. Add AAAA only if IPv6 is configured. Allow inbound TCP 80 and 443 for Caddy and keep SSH access restricted. Keep port 5080 on loopback. Use direct DNS for the pilot so extraction requests can wait for the application response.

Build a framework-dependent release from the repository:

```sh
dotnet publish web/MelloRoos.Web.csproj -c Release -r linux-x64 --self-contained false -o out/linux-x64
```

## Install and start

On the VPS, create the `melloroos` system account and a private state directory:

```sh
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin melloroos
sudo install -d -m 0755 /opt/melloroos/releases
sudo install -d -o melloroos -g melloroos -m 0700 /var/lib/melloroos
sudo install -d -m 0700 /etc/melloroos
```

Upload the publish directory as a new, uniquely named release under `/opt/melloroos/releases`. Keep it root-owned and readable by the service user. Point `/opt/melloroos/current` at that release. Keep the previous release for rollback.

- Install `melloroos.service` under `/etc/systemd/system/`.
- Install the dated Debt ID workbook as `/var/lib/melloroos/DebtId_Listing.xlsx`, readable by `melloroos` only. The sheet supplies candidate IDs as of the audit. Manual entry remains possible and has no live status check in the offline pilot.
- Install `model.env.example` as `/etc/melloroos/model.env`, owned by root with mode `0600`. Enter the approved API credential and model there. Choose a model supported by that API project. Keep the workbook, account file, session keys, and credentials outside release archives and Git.
- Replace the hostname in the supplied Caddyfile and add the site to the host's Caddy configuration. Validate with `sudo caddy validate --config /etc/caddy/Caddyfile` before reloading Caddy.

Create individual accounts one at a time and give each reviewer their password privately:

```sh
sudo -u melloroos sh -c 'umask 077; MELLOROOS_CLIENTS_PATH=/var/lib/melloroos/clients.json /usr/bin/dotnet /opt/melloroos/current/MelloRoos.Web.dll client add reviewer'
sudo systemctl daemon-reload
sudo systemctl enable --now melloroos
sudo systemctl enable --now caddy
sudo systemctl reload caddy
```

## Verify and recover

- Confirm both units are active. Check `journalctl -u melloroos -u caddy` for startup and proxy failures.
- Check the HTTP-to-HTTPS redirect and certificate from a device away from the office. Confirm that an unauthenticated API request gets 401, then sign in and confirm the session cookie is Secure.
- Upload a representative batch that includes a scanned PDF. Verify workbook matches, review, and SQL export. Try three reviewers submitting at once and record wait time. Keep a browser tab open until its batch completes.
- Keep a protected backup of the workbook, accounts, and session keys. Test recovery to a separate directory. Export completed reviews that need to survive a browser reset.
- To roll back code, repoint `/opt/melloroos/current` to the prior release, restart `melloroos`, and repeat the HTTPS and sign-in checks. Plan restarts around active batches.
