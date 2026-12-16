# Linux deployment

## Prepare

The pilot VM is named `ctd-extractor`. The hostname decision is settled and the DNS change is pending. Add an `extractor` A record on a domain you can manage, using the VM's current reserved external IPv4 address from Compute Engine. Continue the setup wizard with the full hostname once it resolves to that address.

Use a Linux x64 VM with the .NET 10 SDK, Git, Caddy, `poppler-utils`, `tesseract-ocr`, and `tesseract-ocr-eng`. The steps below assume the SDK installs .NET at `/usr/bin/dotnet`. Point an A record for the extractor hostname at the VM. Add AAAA only if IPv6 is configured. Allow inbound TCP 80 and 443 for Caddy and keep SSH access restricted. Keep port 5080 on loopback. Use direct DNS for the pilot so extraction requests can wait for the application response.

Build a framework-dependent release from the repository:

```sh
dotnet publish web/MelloRoos.Web.csproj -c Release -r linux-x64 --self-contained false -o out/linux-x64
```

## Install and start

Install Git and the .NET 10 SDK, then create a **read-only** GitHub deploy key for the VM:

```sh
sudo apt-get update
sudo apt-get install -y git dotnet-sdk-10.0
sudo install -d -m 0700 /root/.ssh
sudo ssh-keygen -t ed25519 -N '' -C 'ctd-extractor deploy' -f /root/.ssh/id_ed25519
sudo cat /root/.ssh/id_ed25519.pub
```

Add the displayed public key in the repository's **Settings → Deploy keys** and leave write access disabled. Never copy the private key (`/root/.ssh/id_ed25519`) into GitHub or the repository. See [GitHub's deploy key instructions](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys).

After the `codex/restore-review-workflow` branch has been pushed, clone it on the VM:

```sh
sudo install -d -m 0755 /opt/melloroos
sudo git clone --branch codex/restore-review-workflow git@github.com:SeanPala/Mello-Roos.git /opt/melloroos/source
```

Provision the service account, private data directory, service unit, model environment file, and Caddy site as described below. Then publish and activate the first release:

```sh
sudo /opt/melloroos/source/scripts/deploy-gcp-vm.sh codex/restore-review-workflow
```

On the VPS, create the `melloroos` system account and a private state directory:

```sh
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin melloroos
sudo install -d -m 0755 /opt/melloroos/releases
sudo install -d -o melloroos -g melloroos -m 0700 /var/lib/melloroos
sudo install -d -m 0700 /etc/melloroos
```

The deploy script fetches the selected branch, publishes a uniquely named release under `/opt/melloroos/releases`, switches `/opt/melloroos/current`, restarts the service, and restores the previous release if startup fails.

- Install `melloroos.service` under `/etc/systemd/system/`.
- Install the wider 2,968-row Debt ID workbook as `/var/lib/melloroos/DebtId_Listing.xlsx`, readable by `melloroos` only. The sheet supplies exact path candidates and has no live Debt status or type check.
- Install `model.env.example` as `/etc/melloroos/model.env`, owned by root with mode `0600`. Enter the approved API credential and model there. Choose a model supported by that API project. Keep the workbook, account file, session keys, and credentials outside release archives and Git.
- Replace the hostname in the supplied Caddyfile and add the site to the host's Caddy configuration. Validate with `sudo caddy validate --config /etc/caddy/Caddyfile` before reloading Caddy.

Create individual accounts one at a time and give each reviewer their password privately:

```sh
sudo -u melloroos sh -c 'umask 077; MELLOROOS_CLIENTS_PATH=/var/lib/melloroos/clients.json /usr/bin/dotnet /opt/melloroos/current/MelloRoos.Web.dll client add reviewer'
sudo systemctl daemon-reload
sudo systemctl enable melloroos
sudo systemctl enable --now caddy
sudo systemctl reload caddy
```

Run the deploy command once the service unit and private environment file are installed; it restarts `melloroos` on each release. For later updates, push the new commit to `codex/restore-review-workflow`, then run this on the VM:

```sh
sudo /opt/melloroos/source/scripts/deploy-gcp-vm.sh codex/restore-review-workflow
```

The Git deploy key is read-only. The app key, workbook, accounts, session keys, and saved data remain outside the release directory and are not replaced by the deploy script.

For the server RMA browser, install the updated `melloroos.service` unit and run
`sudo systemctl daemon-reload` before restarting. The unit points
`MELLOROOS_RMA_LIBRARY_ROOT` to `/opt/melloroos/library/CA`. The `melloroos`
account needs directory traversal and PDF read access there. The release script
does not copy the workbook or reinstall the unit.

## Verify and recover

- Confirm both units are active. Check `journalctl -u melloroos -u caddy` for startup and proxy failures.
- Check the HTTP-to-HTTPS redirect and certificate from a device away from the office. Confirm that an unauthenticated API request gets 401, then sign in and confirm the session cookie is Secure.
- Upload a representative batch that includes a scanned PDF. Verify workbook matches, review, and SQL export. Try three reviewers submitting at once and record wait time. Keep a browser tab open until its batch completes.
- Keep a protected backup of the workbook, accounts, and session keys. Test recovery to a separate directory. Export completed reviews that need to survive a browser reset.
- To roll back code, repoint `/opt/melloroos/current` to the prior release, restart `melloroos`, and repeat the HTTPS and sign-in checks. Plan restarts around active batches.
