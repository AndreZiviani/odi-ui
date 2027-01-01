# odi-ui

A web configuration UI for the **ODI DFP-34X-2C2** GPON SFP ONU stick
(Realtek RTL9601D, RLX5281, big-endian MIPS). It builds `confd`: a small,
freestanding daemon plus a static JS/HTML page, driven by a data-driven schema
rather than hand-written handlers, so adding a configuration key is a data
change, not a new C handler or a reflash.

Part of [odi-oss](https://github.com/AndreZiviani/odi-oss), the open firmware
project for this stick.

## What it does

- **Status** — the receive and transmit levels on the class B+ window, with
  the margin to each edge; ONU state, alarms, forwarding rates, learned MAC
  addresses.
- **Config** — the keys the image reads, on subtabs by what they are for
  (Line, VLAN, ONU identity, Network, Services), each labelled with what
  applying a change costs; the stock-only keys, read-only.
- **OMCI** — what the OLT actually provisioned, in sentences, and the raw MIB
  underneath it.
- **System** — both firmware partitions and what each one holds, image upload
  and write, one-shot trial boot; credentials and SSH keys; backup, restore,
  reset; kernel log and ping.

On the **stock/OEM firmware**, `confd` runs alongside the vendor's `boa`, on
its own port — it does not replace it. On the **odi-oss image**, `boa` is
gone entirely and `confd` replaces it, serving on port 80.

See [`docs/DESIGN.md`](docs/DESIGN.md) for why it is built this way (schema
generation, MIB vs config semantics, the OMCI feature bitmasks, firmware trial
boot, authentication model, and more) and [`docs/API.md`](docs/API.md) for the
HTTP API reference.

English is built in. Choose a language next to the theme button or on the
sign-in page. The choice stays in that browser. See
[`docs/LOCALIZATION.md`](docs/LOCALIZATION.md) to add a translation.

## Screenshots

From the qemu preview (`scripts/preview.sh`) with recorded fixtures; identifiers are placeholders.

| Status | Config |
|---|---|
| ![Status: a headline that says the line is up and what to set on the router, receive and transmit levels on the class B+ window, registration, and the stick drawn from fibre to router](docs/screenshots/ui-status.png) | ![Config, VLAN subtab: what does your router send, one answer picked, what each answer puts on the fibre and at the router, and the save bar](docs/screenshots/ui-config.png) |
| **Learned addresses** | **OMCI services** |
| ![Error counters, forwarding rates and the MAC table the switch learned, with a multicast group](docs/screenshots/ui-mactable.png) | ![OMCI services: each service drawn from the fibre to the router, with what the stick does to its VLAN](docs/screenshots/ui-services.png) |
| **Firmware** | **Trial boot** |
| ![Firmware: both partitions, what each holds, and the stock-firmware warning](docs/screenshots/ui-firmware.png) | ![A trial boot: the banner on every page, with Commit to this image](docs/screenshots/ui-trial.png) |
| **What committing means** | **Light theme** |
| ![Firmware during a trial, with the What committing means disclosure open](docs/screenshots/ui-committing.png) | ![Status page in the light theme](docs/screenshots/ui-status-light.png) |
| **Phone width** | **Watch live** |
| ![Config at phone width: the VLAN answers stacked, and the save bar](docs/screenshots/ui-config-mobile.png) | ![Watch live on the Receive meter: the level once a second over two minutes, 4.2 dB better than at the start](docs/screenshots/ui-light.png) |

## Getting it

Either download `confd`, `confd-assets.tar.gz` and `SHA256SUMS` from a
[release](https://github.com/AndreZiviani/odi-ui/releases), or flash an odi-oss image, which
already bakes both in (odi-oss `src/fetch-releases.sh`) and starts the daemon at
boot.

## Building and testing

Everything compiles in a container, pulled with no login or token; `make check`
(part of `make`) runs on the host and also needs `python3`, `node` and a C
compiler:

```sh
make            # confd, verify (ELF shape + ISA audit), check, smoke
make release    # everything CI does, including the release assets
```

See [`docs/BUILDING.md`](docs/BUILDING.md) for the toolchain image, deploying
to a stick, and every test in detail.

## License

GPL-2.0-or-later. See [`LICENSE`](LICENSE).

## Related

- [odi-oss](https://github.com/AndreZiviani/odi-oss) — the parent project
- `~/git/odi-sandbox` — the firmware image, provisioning runbooks, line profiles
- `odi-sfp-exporter` — the Prometheus exporter and the freestanding runtime
