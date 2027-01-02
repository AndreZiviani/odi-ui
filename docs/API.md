# API reference

Quick reference for `confd`'s HTTP API. Every write route also validates and
authenticates as described in [`DESIGN.md`](DESIGN.md#authentication) — this
page is the wire contract, not the rationale. See `DESIGN.md` for why each
route behaves the way it does.

Every request, before the credential is looked at, must carry a `Host` that is an
IP literal, a single label or a private suffix (`.local`, `.lan`, `.home.arpa`,
`.localdomain`, `.internal`, `.localhost`, `.home`), or a name listed in
`/etc/config/confd.hosts` (read on every request; edited with `/api/hosts`
below); anything else is `403` (DNS rebinding). A request a
browser marks `Sec-Fetch-Site: cross-site` or `same-site` is `403` unless it is a
top-level navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`),
and never for a path under `/api/`. (Browsers send `Sec-Fetch-*` only to HTTPS and
`localhost`, so over plain HTTP to the stick this rule rarely applies.)

Every route but the sign-in ones (below) needs a credential: the session cookie
a browser gets from `/api/login`, or an HTTP Basic header, which is what `curl`
and scripts send. Send Basic up front (`curl -u`, `wget --auth-no-challenge`):
the `WWW-Authenticate` challenge is sent only in answer to a Basic header that
was wrong, never to a request with no credential, so that a browser never opens
its own password dialog. Without a credential, a `GET` that accepts
`text/html` (a browser opening a page) is `303` to `/login`, anything else is
`401`. A wrong credential costs one second.

All writes refuse a cross-site `Origin`, and (for `/api/config`) read every
value back before reporting success.

confd serves one request at a time; the one exception is `/api/flash-backup`,
which a child of its own sends. A route that runs a child process holds
every other request until it answers, up to the bound it is given (in
`src/confd.h`): `/api/status` and `/api/l2` run `diag` (3 s),
`/api/light` too (1.5 s); `/api/ping` runs
`ping -c 3 -W 2` (6 s); `/api/omci`, `/api/voip` and `/api/voip/secrets` run
`omcicli` (2 s); `/api/values`, `/api/init`, `/api/backup`, `/api/config` and
`/api/reset` run `flash` (5 s each run; a read is two runs, `cs` then `hs`);
`/api/apply` runs `apply.sh` (25 s); `/api/hostlink` runs its scripts (20 s);
`/api/netaddr` runs `mgmt-addr.sh` (30 s); `/api/identity-trial` runs `identity-trial.sh`
(10 s for its status, which a `POST` asks for first, then 30 s); `/api/diag` runs the bundle script
(180 s, then up to 8 s to clean up); `/api/identity-snapshot` runs `identity.sh` (5 s to show, 20 s to
restore or keep); `/api/firmware` and the `firmware` part of `/api/init` run
`nv` twice (`env`, `fallback`, 2 s each) and, until it has answered once,
`flash get` (5 s), and a `POST` to `/api/firmware`
also runs `nv setenv` (12 s) for a try or a cancel, `nv commit` (10 s) and then
`slot-state.sh` (12 s) for a commit, the flash starter (180 s) for a write, and
the reboot script (3 s, after the answer is sent) for a reboot. A bound that is
hit is reported in the route own answer, never as an empty success. Adding an SSH key runs
`mkdir -p` (2 s). Only file reads, with no fork, answer
the sign-in routes, `/api/pon-state`, `/api/ponload`, `/api/flows`, `/api/ntp`,
`/api/log`, the image-file routes, `/api/hosts`, `/api/switch`, `/api/voip/status`, a `GET`
of `/api/hostlink` and `/api/netaddr`, and a `GET` of `/api/sshkeys`.

A body is sent with one `Content-Length`, and is exactly that many bytes:
anything sent after them is not read, and with no `Content-Length` there is no
body. A value that is not a decimal number on a line of its own (empty,
letters, a sign, a list, a bare CR after the digits), or two `Content-Length`
headers that disagree, whatever their size, is `400` on any route, before the
credential is looked at; the same value sent twice is accepted. A body larger
than the route takes is `413`. A request with a `Transfer-Encoding` header,
with any value or none, is `501` on any route, before the credential is looked
at: chunked bodies are not read.

Against a credential file that holds a hash, a credential with a control
character in it is `401`. The first right password after confd started or the
file changed takes about 0.4 s to check, and a check that follows a wrong one
in that state waits up to 1.6 s more before it is answered: see DESIGN.md,
"The file holds a hash".

## The page

`/`, `/style.css`, `/app.js` and the other files of the page carry an `ETag`
and `Cache-Control: private, no-cache`, and answer `304` to a matching
`If-None-Match`. A release image holds `app.js` and `style.css` compressed
only, and confd sends them with `Content-Encoding: gzip` and `Vary:
Accept-Encoding`. A request whose `Accept-Encoding` does not name `gzip` gets
`406`; one with no `Accept-Encoding` gets the compressed file. With `curl`, use
`--compressed`.

## Sign in

    GET  /login                          the sign-in page (and /login.js, /style.css),
                                          no credential needed; `303` to `/` when the
                                          browser already has a live session
    GET  /api/pon-state                   no credential needed; 204 when disabled (default),
                                          else 200 {"state":"registered|not_registered|unknown"};
                                          no-store, host and cross-site checks apply
    GET  /api/device-name                 no credential needed; 200 {"name":"..."}, the
                                          saved ODI_DEVICE_NAME, or "" when none is saved
                                          (or it holds anything but printable ASCII without
                                          a quote, < or &, or is over 32 characters); only the name, nothing else of
                                          the store, read from the odi-only key file
                                          without running `flash`, so it never waits
                                          on a child process. The sign-in page shows
                                          it. Before this the name was readable only
                                          after sign-in.
                                          no-store, host and cross-site checks apply
    POST /api/login    user=...&password=...
                                          200 `{"ok":true}` with
                                          `Set-Cookie: odi_session=<32 hex>; Path=/; HttpOnly; SameSite=Strict`;
                                          401 `{"ok":false,"error":"wrong username or password"}`
                                          after one second; 403 from another site
                                          (a foreign or `null` Origin); 500 when no
                                          random bytes could be read
    POST /api/logout                     ends the session the cookie names, clears the
                                          cookie, `303` to `/login?out=1`; any method,
                                          any Origin, no credential needed. A request
                                          with a Basic header and no session gets the
                                          old answer instead: 401 with a fresh
                                          challenge and a "Signed out" page

A session is held in RAM, 8 at most (a ninth sign-in drops the least recently
used), and ends after 30 minutes without a request, after 24 hours in all, when
confd restarts, or at sign-out. A password change through `/api/password` ends
every session but the one that made it.

## Config and values

    GET  /api/static                     what the page reads at start that changes only
                                          with the image, in one answer:
                                          {"schema","meta","consumers","settings",
                                          "features","baseline": rows as their own
                                          routes answer them, "defaults": object}.
                                          `ETag`, `Cache-Control: private, no-cache`;
                                          304 with no body to a matching `If-None-Match`.
                                          500 when keys.tsv is missing, like /api/schema
    GET  /api/init                       what the page reads at start that the device
                                          holds: {"values","firmware","hostlink"}, each
                                          as /api/values, /api/firmware and /api/hostlink
                                          answer it; `no-store`; 500 when the config store
                                          cannot be read, like /api/values
    GET  /api/settings                  settings.tsv as JSON, [] when absent;
                                          its columns are described in its header
    GET  /api/values                     current values, as the daemon's own parser sees them;
                                          while the built-in admin:admin is in force the
                                          identity and secret keys are listed with an empty
                                          value (as /api/init does)
    POST /api/config   key=value&key2=value2
                                          per-key result, apply class, and whether
                                          that class is a traced fact or an assumption;
                                          identity keys need `_confirm=identity`.
                                          On odi-oss also `needs` (the actions),
                                          `stock` and `interrupts` (whether the
                                          omci action drops the fibre service)
    POST /api/apply     what=network|omci|omci-live|syslog|ntp|dns|igmp|sfp|pause|mcast|mgmt-vlan|tz
                                          apply.sh on odi-oss (`omci` signals the
                                          running omcid to reload: a VLAN change is
                                          rebuilt in place, an identity change
                                          re-registers the ONU); without it, `omci`
                                          restarts omci_app. No `what`, or an empty
                                          one, is `omci`. `omci-live` runs
                                          `apply.sh omci-live`: nothing that
                                          re-registers; with an identity change
                                          waiting in the store nothing is applied
                                          and the answer carries `deferred: true`.
                                          After an apply that left the ONU off the
                                          line (a failed activation), omcid
                                          re-registers it all the same: apply.sh
                                          exits 4 once that worked or still runs
                                          at its bound, and the answer carries
                                          `ok: true` and `reregistered: true`:
                                          the re-registration has started. A
                                          plain `omci` that exits 4 is a failure.
                                          An apply.sh without that verb stops at its
                                          usage line, and an image without apply.sh
                                          would only restart omci_app: both answer
                                          `unsupported: true` and apply nothing. A
                                          confd older than `omci-live` answers it
                                          400, as any unknown `what`. 400 as well
                                          for a `what` that does not decode, or a
                                          body with a field name that does not
                                          decode: neither is read as no `what`
    GET  /api/identity-snapshot            configured admin only; available false if absent,
                                          otherwise image, taken, and 13 keys with
                                          captured/current presence or equality only;
                                          identity.sh show gets 5 s, then available false;
                                          403 while the built-in default is in force
                                          (`defaultauth`), 503 while the credential file
                                          cannot be read, on every method of the route
    POST /api/identity-snapshot  _confirm=identity
                                          configured admin only; calls identity.sh restore
                                          on the first on-stick snapshot; returns ok,
                                          omci and reboot flags (no apply or reboot);
                                          identity.sh restore gets 20 s; 404 when there is
                                          no snapshot.
                                          No identity values or script output are returned
    POST /api/identity-snapshot  _confirm=identity&action=keep
                                          configured admin only; calls identity.sh replace
                                          --yes (fixed argv): the current stored values become
                                          the snapshot; returns ok only (nothing applied);
                                          gets 20 s; 404 when there is no snapshot. Any other
                                          body is 400
    POST /api/switch    name=...&on=0|1  create or remove one allowlisted switch file:
                                          `omci-identity.on`; `confd.setup`, the setup
                                          wizard marker below; and `update-check.off`
                                          (present means the page does not look for
                                          new odi-oss releases, and does not compare an
                                          upload with them, for every browser; the look
                                          itself is made by the browser, the stick
                                          contacts nothing). `/api/firmware` reports
                                          all four under `switches`; `login-pon-state.on`
                                          enables the coarse public sign-in status, only
                                          with a configured admin credential

The page's data files, each a TSV from `/etc/confd/` (or its override in
`/etc/config/confd/`) served as a JSON array of objects, one per row:

    GET  /api/schema                     keys.tsv: name, store, address, section,
                                          type, apply, writable, common;
                                          500 {"error":"no schema"} when absent
    GET  /api/meta                       meta.tsv: name, label, help, options,
                                          depends, range; [] when absent
    GET  /api/consumers                  consumers.tsv: name, apply, readers
                                          (which programs read each key); [] when absent
    GET  /api/features                   features.tsv: mask, bit, feature, module
                                          (the OMCI_CUSTOM_* bits decoded); [] when absent
    GET  /api/baseline                   baseline.tsv: name, value; [] when absent
    GET  /api/defaults                   the image defaults, from /etc/config_default.xml
                                          and /etc/config_default_hs.xml, in the
                                          /api/values shape; {} when neither exists

Refused regardless of schema: `LAN_SDS_MODE`, `LAN_SPEED_MODE`, `FIBER_MODE`.

## MIB and services

    GET  /api/omci      cmd=...          `omcicli mib get` passthrough; refuses
                                          `get tables` outright (see DESIGN.md).
                                          Also refuses (403) classes 148, 157,
                                          307 and 65530, their names and `all`: they hold
                                          secrets the OLT provisioned.
                                          `me` is a class id (1-65535) or a table
                                          name (letters, digits, `_`, 39 at most);
                                          `entity` is optional hex, 1-4 digits (16
                                          bits), `0x` allowed
                                          `cmd=state`: `omcicli state` (ONU state,
                                          MIB data sync, dropped frames and, from
                                          an omcid with it, the `mib resets` line:
                                          OLT and local resets, OLT resets in the
                                          window, whether that is a loop). odi-oss
                                          only: 400 without /proc/odi_gpon/status,
                                          nothing run. The Status tab's link check
                                          reads it at most once a minute in O5,
                                          with `cmd=services` while the router gets
                                          no answer or nothing of it goes out, and
                                          once for each change of the MIB, new O5 or
                                          apply while Status is open; with nothing going
                                          out also the classes 47, 11,
                                          329 (and 130, 266 when the stick tags),
                                          once until the MIB changes
                                          `cmd=services`: `omcicli services` (the
                                          VLAN rules omcid installed, one line per
                                          service, and a summary line); odi-oss
                                          only, refused like `cmd=state`. The
                                          Services tab draws its service lanes
                                          from it, once when the tab opens and on
                                          Read again, with `cmd=state` (also the
                                          card What the OLT asked for), `me=268` when a
                                          rule is installed, and `me=281`, `me=280`
                                          and `cmd=dump&what=conn` only when a rule
                                          needs them. The tables behind the lanes
                                          (`me=7,131,84,171,47,262,268`) are read when
                                          their fold is opened
                                          `cmd=vlan`: `omcicli vlan` (the VLAN
                                          handling omcid runs, and why a stored key is
                                          not in force); odi-oss only, refused like
                                          `cmd=state`. Read by Config > VLAN when it
                                          opens, after an apply, on Read again, and with
                                          the status poll, 20 times at most, while the
                                          OLT has not set up the line yet
                                          `cmd=dump&what=conn|srvflow|qmap|tasks`:
                                          `omcicli dump <what>`, nothing else of
                                          `dump` is reachable; any other `what` is 400
                                          Any other `cmd` is 400; `cmd=tables` is
                                          refused by name. The answer is
                                          {"raw","truncated","ok"} (plus `error` when
                                          omcicli failed, timed out or is absent)

    GET  /api/voip                       the phone lines the OLT provisioned:
                                          {"raw": `omcicli voip`, "truncated", "ok"},
                                          or {"ok":false,"error"} with the raw text
                                          (no omcicli, timeout, refused). The masked
                                          view only: number, display name and login
                                          are masked (`MASKED`; before odi-oss v1.25.0 with the last four
                                          characters), the password is only said to be
                                          set. The argv is fixed, so no field can add
                                          `--secrets`
    POST /api/voip/secrets  password=... the same view with the number, name, login and
                                          password in clear, for a caller that repeats
                                          the admin password in the body. 403 on a wrong
                                          password (after a one-second delay) and while
                                          the built-in default is in force (see
                                          `defaultauth`), 503 while the credential file
                                          cannot be read, 400 without a password, 503 `{"ok":false}` and no
                                          output when the image has no omcicli.
                                          Nothing is logged and confd wipes the
                                          password and the output after answering
    POST /api/voip/status  port=1&state=registered
                                          the router tells the stick what its SIP
                                          client is doing, for the VoIP line status the
                                          OLT reads (odi-oss `OMCI_VOIP_LINE_REPORT=1`,
                                          off by default; without it the report is kept
                                          and shown but the OLT is told nothing).
                                          `port` is 1 or 2; `state` is one of `none`,
                                          `registered`, `in_session`, `failed_icmp`,
                                          `failed_tcp`, `failed_auth`, `failed_timeout`,
                                          `failed_server` (registration failures),
                                          `failed_invite_icmp`, `failed_invite_tcp`,
                                          `failed_invite_auth`, `failed_invite_timeout`,
                                          `failed_invite_server` (invite failures);
                                          G.988 9.9.11 voice server status 0 to 12. Nothing else is read: no number,
                                          login or password belongs in the body, and
                                          none is stored or logged. 200 `{"ok":true}`,
                                          400 for a bad port or state, 403 while the
                                          built-in default is in force or from another
                                          site, 503 while the credential file cannot be
                                          read, 401 without a credential. The
                                          report is kept in RAM with the stick's uptime
                                          and counts for 300 s: repeat it at least every
                                          few minutes (every 60 s is plenty), or the
                                          line status goes back to "config done". A
                                          router script can use
                                          `curl -s -u admin:PASSWORD --data
                                          'port=1&state=registered'
                                          http://STICK/api/voip/status`
    GET  /api/voip/status                what is held: {"ok":true,"ttl":300,"ports":
                                          [{"port":1,"state":"registered","age":12}]},
                                          `age` in seconds; a port with no report is
                                          absent

## Status and diagnostics

    GET  /api/status                     {"raw": one diag run (rx/tx power,
                                          temperature, voltage, bias current, ONU
                                          state, alarms, port counters)}; the page
                                          splits it on the prompt.
                                          {"error":"diag failed"} on failure.
                                          `chip_temp` rides along when the kernel has the
                                          hwmon device `rtl9602c_soc` (found by name in
                                          /sys/class/hwmon/hwmon0..7, file reads only):
                                          {"celsius":71.3,"max":95.0,"crit":110.0,
                                          "max_alarm":false,"crit_alarm":false}, degrees C
                                          with one decimal; a member is there only if its
                                          file is (temp1_input, temp1_max, temp1_crit,
                                          temp1_max_alarm, temp1_crit_alarm; older images
                                          have no limits or alarms); absent entirely
                                          without the device or temp1_input (stock image).
                                          For the stick diagram, one line of a file each,
                                          as a string after the prefix that finds it, and
                                          absent when the file or line is: `cpu` (/proc/stat
                                          "cpu "), `mem_total` and `mem_avail` (/proc/meminfo
                                          "MemTotal:", "MemAvailable:"), `onu_id`
                                          (/proc/odi_gpon/status "onu_id ", odi-oss;
                                          -1 for none), `alloc_ids` ("alloc_ids ",
                                          odi-oss: the count, then each Alloc-ID the
                                          OLT assigned), `o7_hold` ("o7_hold ",
                                          odi-oss: "keep N held N"), `o3_o4`
                                          ("onu_transitions O3 O4 ", odi-oss: how
                                          often the ONU entered ranging since boot;
                                          absent until it first did), `o5_ms`
                                          ("onu_state_ms O5 ", odi-oss: milliseconds in
                                          O5 since boot), `o5_o2` ("onu_transitions O5 O2 ",
                                          odi-oss: how often the OLT deactivated the ONU
                                          in O5 since boot; absent until it first did),
                                          `last_drop` (odi-oss: "none" with no exit
                                          from O5 since boot, else {"at","cause",
                                          "back_ms"} of the last one, from
                                          /proc/odi_gpon/drops: `at` in seconds of
                                          uptime, `cause` as on the kernel
                                          event=onu_state line, "then":"los" added when
                                          the light went before the line was back and
                                          was not the cause, `back_ms` missing while
                                          not back or when the record closed first
                                          (then "o5_s", the seconds in O5 from the
                                          same status reading, while the line is in O5),
                                          and "again":"1" in its place when a full
                                          record lost the lines of a later exit;
                                          the record is read only when the O5
                                          transition totals changed, and at most
                                          once in 15 s of uptime; while a newer exit
                                          waits for that, the member is absent),
                                          `pon_id` (/proc/odi_gpon/status "pon_id ", odi-oss:
                                          what the OLT says of itself, "odn_class N
                                          reach_extender N tol N id HEX ms N"; absent
                                          when the OLT sends no PON-ID),
                                          `ranging` (/proc/odi_gpon/status "ranging_time ",
                                          odi-oss: "eqd_bits N protection_path N ..." from
                                          the last Ranging_Time, or "none"),
                                          `ploam_pw` (/proc/odi_gpon/ploam, odi-oss:
                                          "<asked> <sent>" since boot, the downstream
                                          Request_Password messages received, whatever
                                          ONU-ID they name, and the upstream Password
                                          messages pushed, three for each request the
                                          stick answered; counts only, never the
                                          password; absent without the file),
                                          `in_state_s` (/proc/odi_gpon/status "in_state_s ",
                                          odi-oss: whole seconds in the current ONU state on
                                          the monotonic clock; in O5, how long the line has
                                          been up),
                                          `host_link` (odi_switch host_link, "0" or "1") and
                                          `host_mode` (/var/run/host-serdes "running=").
                                          `uptime`: the whole seconds of /proc/uptime
                                          `prev_boot`: why the previous boot ended, the
                                          text after "previous boot: " in
                                          /proc/odi_ramlog_prev (odi-oss, ends in
                                          reason=<name>[:<detail>], reason=power after a
                                          power cut), at most 200 bytes, kept from the
                                          first read that worked; missing on a stock slot
                                          For the shared PON section, from one read of
                                          /proc/odi_gpon/counters (odi-oss), so they belong
                                          to one driver sample: `ds_superframe`
                                          ("ctr_ds_superframe ") and `ds_gem_idle`
                                          ("ctr ds_gem_idle ", a 64-bit total), both or
                                          neither; with them `ds_fec` ("ctr_fec_now ds ")
                                          and `ds_gem_idle_sat` ("ctr_saturated ds_gem_idle ",
                                          there when a sample ever read the idle register
                                          full), each absent when its line is. A driver
                                          without ctr_ds_superframe sends none of them.
                                          From the same read `ds_grants` ("ctr
                                          ds_bwmap_accepted "): the upstream grants the
                                          ONU took, also in /api/ponload
    GET  /api/light                      {"ok":true,"raw": one diag run with only
                                          `pon get transceiver rx-power`}, the receive
                                          level alone: the page asks once a second while
                                          Watch live is on, and gives an answer up after
                                          3 s. "-inf" for no light. Nothing
                                          is kept. {"ok":false,"error":"diag failed"} on
                                          failure. 404 on a confd without it
    GET  /api/ponload                    {"ok":true} with the shared PON members of
                                          /api/status (`ds_superframe`, `ds_gem_idle`,
                                          `ds_fec`, `ds_gem_idle_sat`, same rules) and
                                          `onu_state` (/proc/odi_gpon/status "state ",
                                          e.g. "5 (O5)"). File reads only, no diag, so the
                                          page asks every second while Status is shown;
                                          the driver samples once a second. Also
                                          `pon_in_octets` and `pon_out_octets`, the PON
                                          port (2) ifInOctets and ifOutOctets as decimal
                                          strings of the 64-bit counters, read with
                                          ioctl MIB_GET on /dev/odi_sw (no diag, no fork),
                                          for the rates on the fibre line; neither when
                                          the device is missing or a read fails. For the
                                          Errors and drops card, decimal strings of the
                                          totals, each absent when its source is:
                                          `ds_bip_err`, `ds_fec_uncorr` and
                                          `ds_fec_corr` ("ctr ds_bip_err_blocks ",
                                          "ctr ds_fec_uncorrectable_cw " and
                                          "ctr ds_fec_corrected_cw " of the same read of
                                          counters, 64-bit); `host_discards`,
                                          `host_drop_events`, `host_pause_tx`,
                                          `host_pause_rx` (port 0) and `pon_discards`,
                                          `pon_drop_events` (port 2), the switch
                                          dot1dTpPortInDiscards, etherStatsDropEvents,
                                          dot3OutPauseFrames and dot3InPauseFrames
                                          registers (32-bit, they wrap). With any of
                                          these also `uptime`, as in /api/status, so the
                                          page can tell a restart from a wrap. Reading
                                          clears nothing, and confd keeps none of it.
                                          Each group is absent without its source; only
                                          {"ok":true} with none.
    GET  /api/flows                      the bytes each GEM port carried, for the rates
                                          of the service lanes: {"ok":true, "flows":
                                          [["ds"|"us", flow index, GEM port, bytes], ...],
                                          "uptime"}, all numbers as decimal strings, from
                                          one read of /proc/odi_gpon/flows (odi-oss). Totals
                                          since the OLT set the flow up, 64-bit, counted by
                                          the driver once a second; a flow set up again
                                          starts from 0. Reading clears nothing, and confd
                                          keeps none of it. A line that is cut or has
                                          another shape is left out. `uptime` as in
                                          /api/status. {"ok":true} alone without the file.
                                          The page asks every 10 s while the lanes are shown
    GET  /api/ntp                        {"now": the stick's clock, epoch seconds,
                                          "ntp": null, or {"event","time","offset",
                                          "stratum","last_sync"} from /tmp/ntp-status
                                          (odi-oss; known events only, values digits,
                                          `.` and `-`), "tz": the first line of /etc/TZ,
                                          the zone the stick applied (tz.sh), or "" when
                                          there is no file or the line is over 64
                                          characters; JSON-escaped}
    GET  /api/log                        the kernel ring buffer: {"raw": one <prio>message
                                          per line, "truncated"}. From /dev/kmsg where the
                                          kernel offers its records (odi-oss), which adds
                                          "lines" ([{"p","us","msg"}], `us` the record time
                                          in microseconds since boot), "synced" (ntpd has
                                          set the clock: last_sync in /tmp/ntp-status) and
                                          "uptime_us"/"now_us", the monotonic and wall
                                          clocks read together; via klogctl otherwise
                                          (stock), raw and truncated only
    POST /api/ping       host=<IPv4>      a literal a host can have (first number
                                          1-223, not 127, no leading zeros), no DNS;
                                          runs `ping -c 3 -W 2` and holds the daemon for
                                          up to 6 s; {"ok","output"}, plus `error` when
                                          there is no ping in the image or it did not end
    GET  /api/l2                         `diag l2-table get entry address valid`
                                          (stock and odi-oss, different column sets)
    GET  /api/flash-backup               the whole flash as one file: the partitions
                                          boot, env, env2, config, k0, r0, k1, r1, in
                                          that order, each found by name in /proc/mtd
                                          and read from /dev/mtdNro. The bytes are
                                          those of the ssh recipe of odi-oss
                                          (docs/FLASHING.md). application/octet-stream,
                                          attachment, Content-Length. It holds the
                                          identity, the password hash, the ssh host
                                          keys and the line logins, so it is refused
                                          like /api/backup: 403 under the built-in
                                          default, 503 when the credential file cannot
                                          be read. 409 while another one is downloading
                                          or a firmware write is running; 500 when a
                                          partition is missing or its node cannot be
                                          opened; 503 when no process can be started.
                                          All of those come before any 200. A read that
                                          fails afterwards closes the connection short
                                          of the Content-Length. Sent by a child of
                                          confd at nice 19, so other requests are
                                          answered meanwhile; the child is ended after
                                          15 minutes, and a client that takes nothing
                                          for 15 s is dropped. While it runs, a
                                          firmware write (action=write) is 409.
                                          Nothing holds back a setting saved during the
                                          download: the config partition is read in the
                                          first part of the file.
    GET  /api/diag                       the diagnostics bundle, a tar.gz download:
                                          runs the image /etc/scripts/diag-bundle.sh
                                          (odi-oss; it collects and redacts) and
                                          streams what it wrote, up to 2 MiB.
                                          500 with {"ok":false,"error","output"}
                                          when the script fails or passes 180 s (65 s was measured on one
                                          stick; the page shows a dialog with a counter while it waits);
                                          501 on an image without the script

## Firmware

    POST /api/upload                     raw tarball as the body (not multipart);
                                          1 byte to 6 MiB, and it must start like a
                                          tar archive (`ustar` at offset 257), else
                                          400 and nothing is kept; 413 for no body or
                                          one over 6 MiB, 409 while a firmware write
                                          is running, 500 when the transfer did not
                                          complete (the peer stopped, the 120 s budget,
                                          /tmp full; nothing is kept). 200
                                          `{"ok":true,"bytes":N,"sha256":"..."}`, the SHA-256
                                          the stick took of the file
    POST /api/firmware   action=write&partition=N&sha256=<hash the upload answered>
                                          409 when sha256 is not that of the last upload
                                          this confd received (another upload since,
                                          the file changed by hand, a confd restart),
                                          when a write is running, when sw_active,
                                          sw_tryactive or sw_commit cannot be read,
                                          when a trial of partition N is pending,
                                          when N is committed in either environment
                                          copy (`nv getenv`, or `nv fallback` on an nv
                                          that has it): the image a failed trial goes
                                          back to, or when `nv fallback` gives no
                                          answer to go by: none in time, killed,
                                          exit 3 (a copy not read in full), or any
                                          answer but these: exit 0 with nothing
                                          (that copy does not set sw_commit), exit 0
                                          with `sw_commit=0` or `sw_commit=1` as the
                                          one line, exit 1 with its line for no
                                          valid second copy, or exit 1 with the
                                          usage text of an nv without the verb.
                                          The upload lives in
                                          /tmp/img.upload.tar; an upload removes
                                          /tmp/img.tar, the ssh path
    POST /api/firmware   action=write&partition=N&sha256=...&image=slot
                                          as above, for an upload that is a tar
                                          of `uImage` and `rootfs` alone, one
                                          firmware partition cut out of a
                                          whole-flash file: confd runs
                                          `fwu_starter.sh --slot-image`, which
                                          writes it with the image own `fwu.sh`.
                                          Every refusal above holds. 400 for
                                          `image` other than `slot` or absent
    GET  /api/firmware                    partitions, versions, build manifest,
                                          `slot_restore` (true when the image has
                                          `/etc/scripts/fwu.sh`, which is what
                                          offers the restore of a partition),
                                          `mgmt_vlan` (true when the switch driver has
                                          the `odi_switch.mgmt_vlan` parameter, which
                                          is what offers `MGMT_VLAN` and
                                          `MGMT_VLAN_ADDR` on Config > Network),
                                          `outer_vid` (whether the image has the key
                                          `VLAN_MANU_OUTER_VID`, by one `flash get`
                                          that is kept; left out when `flash` did
                                          not answer),
                                          `own_line` (the same for `ODI_OWN_LINE`:
                                          whether Config > VLAN offers *Keep separate
                                          from the stock firmware*),
                                          `service_vids` (the VLANs the OLT
                                          provisions for a service, as the switch
                                          driver reports them, `2,100-110`; a
                                          `MGMT_VLAN` in it is refused; "" when
                                          none or not known), `mgmt_vlan_clash`
                                          (the VLAN the driver keeps out because a
                                          service holds it, 0 for none),
                                          `authuser` (the user name of the saved
                                          credential; absent under the default),
                                          `defaultauth` (true when no credential was
                                          set: no `confd.auth` or an empty one, and on a
                                          safe-mode boot that opens the default,
                                          `safe_login` `default` in `/api/hostlink`;
                                          false for a file with content, `admin:admin`
                                          included, as typed or as a hash), `authsaved`
                                          (a password was saved on such a boot: the
                                          page opens, the default stays in force until
                                          the reboot), `switches`, write progress;
                                          `env` (the sw_* of `nv getenv`, empty
                                          unless that nv exited 0 and its dump fit
                                          confd's buffer of 8 KB and 64 bytes: the
                                          8,192 bytes of the largest environment
                                          odi-oss nv reads, and its header and
                                          closing lines),
                                          `fallback` (the sw_* of `nv fallback`, the
                                          other environment copy; empty on stock nv),
                                          `fallback_unsure` (true when that nv gave no
                                          answer to go by, as above, or a dump that
                                          filled that buffer or is not one: no
                                          `Fallback environment: N` line first, or
                                          a sw_commit that is not one line naming 0
                                          or 1; no knowing, so no write is offered,
                                          and `fallback` stays empty),
                                          `slots` ({"0":{"kernel":..., "built":<unix>}},
                                          from each kernel partition's uImage header;
                                          {} when it cannot be read);
                                          `exe`, the path this confd was started from;
                                          `dev_confirm_arp`, only while
                                          `/etc/config/confirm-arp` exists: the IPv4
                                          address in it, or "" when it holds none
                                          (a name, a malformed or out-of-range
                                          address); `dev_breadcrumbs`, true only
                                          while `/etc/config/breadcrumbs.on` exists.
                                          Plain file reads; the UI never writes them
    POST /api/firmware   action=try|commit|cancel|reboot&partition=N
                                          reboot and try answer 409 while a write is
                                          running; cancel sets sw_tryactive to 2 and
                                          answers 409 unless a trial of partition N is
                                          pending
                                          a refused commit answers
                                          {"ok":false,"error":"commit N: <nv reason>"},
                                          e.g. while confirm-arp exists; there is no
                                          force parameter
                                          a commit is accepted only for the running
                                          partition (`sw_active`, read by confd): any
                                          other, or an unreadable `sw_active`, answers
                                          400 {"ok":false,"error":...}; the one-copy
                                          setenv fallback needs that check too and runs
                                          only when nv prints its usage text
                                          `partition` is `0` or `1` for try, commit,
                                          write and cancel, else 400; a write to the
                                          partition this stick is running is 400. On an
                                          image whose `fwu_starter.sh` backgrounds the
                                          flasher (odi-oss) a write answers within
                                          about a second and `/api/firmware` reports
                                          it under `write`; on a stock image the
                                          answer comes when the flasher has finished

## Host port and safe mode (odi-oss)

    GET  /api/hostlink                    the state the image keeps, read with no fork:
                                          the host-port mode and trial
                                          (`/var/run/host-autoneg`), the link mode and
                                          trial (`serdes`: `supported` and `state`, from
                                          `/var/run/host-serdes`), the safe-mode
                                          flag for this boot (`safemode_now`: with
                                          `login` `default` or `stored`, `exit_at`, the
                                          uptime at which the boot reboots by itself, and
                                          `exit` `timed`, `held`, `exiting` or `failed`,
                                          on an image that
                                          writes them) and the record of an
                                          unacknowledged one, `reseed` (the record of
                                          a config store recreated at boot,
                                          `/etc/config/config-reseeded`: `files`,
                                          `build`, `uptime`, or null), the host link,
                                          `safe_login` (what the flag means for the web
                                          login, as the request path judges it: `none`,
                                          `default`, `stored`, or `strict`, the saved
                                          credential or nothing);
                                          `supported` is false on an image without it
    POST /api/hostlink  action=try&mode=on|off
                        action=confirm | revert | ack | reseed-ack
                        action=serdes-try&mode=fiber1g|2500basex|hisgmii|sgmii
                        action=serdes-confirm | serdes-revert | serdes-status
                                          fixed verbs: try, confirm and revert run
                                          `host-autoneg.sh`, ack runs `safe-mode.sh ack`
                                          (it removes the record and holds a safe-mode
                                          boot that would end by itself; it fails once
                                          that reboot has begun),
                                          reseed-ack runs `config-reseed.sh ack`,
                                          the serdes-* ones run `host-serdes.sh try MODE`,
                                          `confirm`, `revert` and `status` (the mode is
                                          checked against the four names, nothing else
                                          reaches the script); bounded at 20 s. A firmware
                                          without a mode answers its usage line with
                                          `ok` false, which the page puts in words. An image
                                          without the script answers
                                          `this image has no /etc/scripts/host-serdes.sh`.
                                          serdes-status also answers the script lines as
                                          `status` (`link`, `link_source`, ...): it forks
                                          (diag), so it is not part of the GET.
                                          `HOST_AUTONEG` and `HOST_SERDES` are never
                                          written by `/api/config`: only `confirm` stores
                                          them

## Management address trial (odi-oss)

`LAN_ROUTES`, the optional static routes of the management interface (up to 8
entries `DEST via GW`, joined by commas; `DEST` is `default` or a CIDR with its
host bits zero, never twice and not the network the stick is on, `GW` an
address inside a management subnet: the first, the second while it is on, or the
network of `MGMT_VLAN_ADDR` while the management VLAN is configured), is the sixth key
of the trial: `try` accepts it alone, or with the address keys, and an empty
value turns the routes off. It is held to a character set (digits, dots,
slashes, commas, spaces and the words `default` and `via`), then to the same
grammar and gateway check as a write to `/api/config`, and goes to the script
as one `KEY=VALUE` word with no shell. A gateway must be a host of a management
subnet (the management VLAN network included while `MGMT_VLAN` and `MGMT_VLAN_ADDR`
are valid and clear of the other two): not the stick own address, not a network or
broadcast address, and a destination is not the VLAN network either. The VLAN keys are
judged against the routes in turn: a write of `MGMT_VLAN` or `MGMT_VLAN_ADDR` that would
leave a stored (or same-request) route with no subnet for its gateway is refused, as
the firmware turns the whole key off then (`vlan_routes_refusal()` in `src/routes.c`,
`vlanRoutesProblem()` in `web/validate.js`). The routes of the address trial are the
stored ones for that check. The script
also refuses a trial that moves the addresses so that a stored gateway leaves the
subnets, unless the same trial sets or clears `LAN_ROUTES`; the page therefore
sends the stored routes with an address change. Where the firmware reports the trial in
`/api/netaddr`, `old_LAN_ROUTES` and `new_LAN_ROUTES` are in the state; a trial
that changes only these has no new address, and the page offers Keep on the page
it is on.

    GET  /api/netaddr                     the state the image keeps (`/var/run/mgmt-addr`,
                                          read with no fork: `phase`, `trial_deadline`,
                                          `prev_ip`, `old_<KEY>`/`new_<KEY>` for the five
                                          keys, the last `event`), `uptime`, and where this
                                          request came from: `via`, the address it was sent
                                          to, and `peer`, the client. `supported` is false
                                          on an image without `mgmt-addr.sh` and in a
                                          safe-mode boot, where the keys are stored directly
    POST /api/netaddr   action=try&LAN_IP_ADDR=...&LAN_SUBNET=...
                        action=confirm | revert
                                          one of three fixed verbs, run as `mgmt-addr.sh`
                                          and bounded at 30 s. `try` takes the keys it
                                          changes (`LAN_IP_ADDR`, `LAN_SUBNET`,
                                          `LAN_ENABLE_IP2`, `LAN_IP_ADDR2`, `LAN_SUBNET2`),
                                          each checked like a write to `/api/config` (type,
                                          the pair rules, the second address not equal to the
                                          first) and then by `network.sh` itself, and answers
                                          before the address moves; the stick applies it a
                                          second later, keeps the old primary up beside it
                                          and reverts after 90 s unless confirmed.
                                          `confirm` passes the script the address and the
                                          client of THIS connection, taken from the socket:
                                          it is refused unless the request arrived on a new
                                          address, which is the proof it works, and only then
                                          are the keys stored. While the script exists
                                          `/api/config` refuses these five keys (outside a
                                          safe-mode boot), so a trial value is never in the
                                          store before it was confirmed

## ISP login trial (odi-oss)

    GET  /api/identity-trial              {"supported":true,"status":{...}}: what
                                          `identity-trial.sh status` prints, as strings:
                                          `phase`, `seconds_left`, `outcome`, `reason`,
                                          `revert_result`, `keys` (names), `light`, `watcher`
                                          and the rest. Never a value. `supported` is false
                                          without the script and with an older one, whose
                                          status has no `seconds_left`. {"error":...} when
                                          the script did not answer
    POST /api/identity-trial action=try[&confirm=1]&GPON_SN=...
                        action=keep | revert
                                          `try` takes any of `GPON_SN`, `GPON_PLOAM_PASSWD`,
                                          `LOID` and `LOID_PASSWD`, each checked like a write
                                          to `/api/config` and passed as one argument. It
                                          stores nothing and answers at once; the script
                                          stores them when the line held, or goes back.
                                          `confirm=1` tries again after two refused changes.
                                          {"ok":...,"output":...} with the words of the
                                          script; 400 for a value that does not fit. While a
                                          trial runs `/api/config` refuses these four keys,
                                          `LOID_OLD` and `LOID_PASSWD_OLD`

There is no route for the redirect. The page on the old address looks for the
new one with a `no-cors` `fetch` of `/` (`credentials: omit`, a throwaway query),
which resolves for any HTTP answer and rejects when nothing answers, so it needs
no CORS grant and sends no credential. The stick answers that fetch with `403`
and the text `cross-site request refused` before it looks at any credential (and
so without the one-second delay a failed sign-in costs); nothing else leaves the
stick. Then it navigates to the new address, a top-level navigation, which is
allowed and answers `303` to the sign-in page there: the session cookie belongs
to the old address. There is no token to hand over (DESIGN.md, "Moving the
management address").

## Setup wizard marker

The setup wizard (`web/wizard.js`) keeps one fact on the stick: whether it was
completed or skipped. It is the switch file `/etc/config/confd.setup`, next to
`confd.auth`, owned by confd and read by nothing in the image, so every browser
agrees and no odi-oss key is involved.

    GET  /api/firmware                   `"switches":{"omci-identity.on":false,"confd.setup":false,"update-check.off":false}`
    POST /api/switch  name=confd.setup&on=1|0
                                          create or remove it; `{"ok":true,"on":true}`.
                                          400 for `on` other than 0 or 1 or a name not
                                          on the allowlist, 401 without the credential, 403 from
                                          another site, as for every write

Absent by default, so a stick nobody has set up shows the wizard when the fibre
has light and the ONU is not in O5; present, the page never opens it by itself
(the Setup button in the header always does). The page writes it on every way
out of the wizard and silently when it first sees O5. A factory reset removes
it with the rest of `/etc/config`.

## Backup and reset

    GET  /api/backup                      both config stores and the other files of the
                                          config partition as one file (format below),
                                          with one comment line for the identity switch:
                                          `<!-- odi-switch omci-identity.on=on -->` (or
                                          `off`); not a <Value/> element, so a reader of
                                          the `flash` output skips it
                                          500 when a dump (`flash all cs`, `flash all hs`)
                                          exits non-zero, prints nothing or does not fit;
                                          403 while the built-in default is in force
                                          (`defaultauth`), 503 while the credential file
                                          cannot be read
    POST /api/restore-file?name=<file>&sha256=<hex>[&confirm=calibration]
                                          body: the bytes of one file of a backup, raw
                                          (with a Content-Length). Writes it, for the
                                          names in the table below only
    POST /api/reset      _confirm=reset   `flash default cs` (service store only;
                                          `hs`, the hardware identity, is not reachable here);
                                          400 without `_confirm=reset`; otherwise 200 with
                                          `ok` and the script `output`, which says why when
                                          `ok` is false

### The backup file

In order: a header comment, the `odi-switch` line, `<!-- odi-files format=1 -->`,
one comment per file, `<!-- odi-end files=N -->`, and the two stores as
`flash all` prints them. The stores are last, so the file ends on a
`</Config>` tag, which `tools/config-backup.sh` of odi-oss checks. One file
comment:

    <!-- odi-file name=dropbear.d/ed25519 mode=600 size=83 sha256=<64 hex>
    <base64, 76 characters a line>
    -->

`name` is the path under `/etc/config`. The files are every regular file of
the partition and of its `dropbear.d` folder, the ones this page does not know
included, except: the two store files (they are the text above), the identity
switch (its own line), what a boot writes about itself (`boot-count`,
`boot-wdt`, `safe-mode`, `config-reseeded`, `odi-reregister`, `trial-diag.txt`,
`breadcrumbs`), the saved log of a crash (`crash-log.gz`, `crash-log.saved`), the empty `.cfgfs_ok_...` marker the stock firmware
makes again by itself, temporary copies (`.new` or `.tmp` in the name), and other
folders (`seedrng`, an override `confd/`). A file that cannot be carried is
named in `<!-- odi-file-skipped name=... reason=... -->`: `size` (over 32 KB,
or 256 KB in all), `count` (over 32 files), `unreadable`, or `name` (a
character outside letters, digits, `. _ -`; the name is then `?`). The files a
restore writes, `confd.auth` and `odi.conf` go in before any other. A file
without `odi-files` is one from before; one that has it and lacks the end
line, or whose sizes or hashes do not match, is cut or damaged and the page
reads nothing from it. It reads
nothing either from one whose two stores are not both whole.

To take the files out without the page or the stick, from the plain file (run
in an empty folder; a `/` in a name becomes `_`, and an empty file is not made):

    awk '/^<!-- odi-file name=/ { f = substr($3, 6); gsub("/", "_", f); next }
         /^-->/ { f = "" }
         f != "" { print > (f ".b64") }' odi-config-backup.xml
    for f in *.b64; do base64 -d "$f" > "${f%.b64}" && rm "$f"; done

The keys in it are private: give the host key and `confd.auth` mode 600.

### Writing one file back

`POST /api/restore-file` is refused like the backup: 403 while the built-in
default is in force, 503 while the credential file cannot be read, 403 from
another origin. The name is compared with this list and is never used as a
path:

| name | what it must hold | mode |
|---|---|---|
| `rtl-3320-backup.bin`, `bosa_calibrate.bin`, `europa.data`, `rtl8290b.data` | 1 byte to 32 KB, and `confirm=calibration` in the query | 600 |
| `dropbear.d/ed25519` | a dropbear ed25519 private key, 83 bytes | 600 |
| `dropbear.d/authorized_keys` | text, up to 4094 bytes | 600 |
| `identity.orig` | a snapshot of `identity.sh`: an `image=` line and a `GPON_SN` line | 600 |
| `confd.hosts` | host names as `/api/hosts` takes them: at most 16, in at most 64 lines and 1022 bytes | 644 |
| `confd.setup`, `update-check.off`, `login-pon-state.on` | up to 16 bytes | 644 |

`omci_mib.cfg` and `omci_custom_opt.conf` are carried and not written either: only
the stock firmware reads them, and it copies its own over them at each start
unless the file sets `DEBUG_MODE`, so one of another build or unit is best put
back by hand.

`confd.auth` is not on it: setting the password under System, Access does the
same, and a restored old one could lock the owner out. `odi.conf` is not
either: its settings go through `/api/config`. The other switch files and
`lan-ip` can cut the page or the line off, so they are set over SSH.

The body is read whole and its SHA-256 compared with `sha256` before anything
is written. A `<name>.new` that a power cut left is removed then. The write needs the size of the file plus 32 KB free on the
partition (507 otherwise), goes to `<name>.new` beside the target, is synced,
read back and compared, and renamed over it, so a failure or a power cut
leaves the old file or the new one. Answers `{"ok":true,"changed":false}` when
the file already holds those bytes (nothing is written),
`{"ok":true,"changed":true}` after a write, and otherwise
`{"ok":false,"error":"..."}` with 400, 413, 500 or 507. Nothing is removed,
and nothing is applied: the SSH host key counts after a reboot,
`authorized_keys` at the next sign-in, `confd.hosts` and the switch files at
once or on the next page load.

The route always answers plain XML. The page encrypts it in the browser when
you give a password (nothing about the password reaches the stick), and the
result is an OpenSSL `enc` file (`Salted__`, 8 salt bytes, AES-256-CBC), with the
key and IV from PBKDF2-HMAC-SHA256 at a fixed 200000 rounds. Without this page or
the stick, decrypt it with:

    openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 \
        -in odi-config-backup.xml.enc -out odi-config-backup.xml

(OpenSSL 1.1.1 or later; it asks for the password.) To encrypt by hand the same
way, drop `-d` and swap the files. The count is not stored in the file, so it is
part of the format; `web/crypto.js` holds it as `ITER`.

The settings of a backup have no dedicated endpoint: the browser replays them
through `/api/config`, key by key — see DESIGN.md. The management address keys of a
backup go through `/api/netaddr` instead when the image has the trial.

## Admin

    POST /api/password   user=...&password=...[&current=...]
                                          current: the password in force, required
                                          once one of its own is set (403 without it
                                          or when wrong, after a second); not asked
                                          while the built-in default is in force.
                                          user 1-64 printable characters, no space or
                                          colon; password 4-128 printable ASCII. Ends
                                          every session but the one that made the change.
                                          Stored as a salted PBKDF2-HMAC-SHA256 hash
                                          (DESIGN.md, "The file holds a hash"), never
                                          as typed. The credential already on flash
                                          as a hash, in a file of mode 0600, is not
                                          written again: the same answer, the file
                                          untouched
    GET  /api/sshkeys                     {"path":..., "keys":[{"i":0,"line":"ssh-ed25519 AAAA... comment"}]}
    POST /api/sshkeys    key=<line>       append; the type is one of ssh-ed25519,
                                          ssh-rsa, ecdsa-sha2-nistp256/384/521 or an
                                          sk- type, the blob is whole base64 that
                                          parses to that same type, one printable
                                          line of at most 1000 characters; a key
                                          already in the file is refused; 403 while
                                          the built-in default is in force
                                          (`defaultauth`), 503 while the credential
                                          file cannot be read
    POST /api/sshkeys    delete=<i>       rewrite the file without line i
                         [&line=<text>]   only while line i still reads <text>, as
                                          the list gave it; 409 when it does not;
                                          400 when `i` is not a number, 404 when the
                                          file has no such line

A missing `authorized_keys` is an empty list. One that cannot be read, or that
does not fit the daemon's 4 KB buffer (4094 bytes fit), answers 500 with
`{"ok":false,"error":...}` to all three, and nothing is written: edit it over
ssh. Listing and removing keys work with the built-in credential too; adding
one does not, since a key is root over ssh: set a password with `POST
/api/password` first (on a safe-mode boot that opened the default, after the
reboot). Send `line` with a delete: without it the number alone decides, and a
list that is out of date removes whatever key holds that line now.

    GET  /api/hosts                       {"path":..., "max":16, "hosts":[{"i":0,"name":"stick.example.net"}]}
    POST /api/hosts      name=<host>      append; lower-cased and stored so. A plain RFC 1123
                                          host name only: letters, digits, hyphens and dots,
                                          a dot in it, parts of 1-63 characters, at most 120
                                          in all, a last part that is not all digits. No
                                          wildcard, IP literal, port, trailing dot, or name
                                          ending in a private suffix (already answered);
                                          a name already in the file is refused; at most 16
                                          names and 1000 bytes in all. 400 with
                                          `{"ok":false,"error":...}` for each refusal;
                                          403 while the built-in default is in force
                                          (`defaultauth`), 503 while the credential file
                                          cannot be read
    POST /api/hosts      delete=<i>       rewrite the file without entry i
                         [&name=<text>]   only while entry i still reads <text>, as the
                                          list gave it; 409 when it does not; 400 when
                                          `i` is not a number, 404 when there is no such
                                          entry

`confd.hosts` is the list of extra names the `Host` check above accepts, one per
line. A change is live on the next request: the file is read each time, so
nothing restarts. A missing file is an empty list. A `#` line is kept and counted,
so `i` is the entry number in the file (blank lines are skipped). A file that
cannot be read, that does not fit the 1 KB the check reads, or that has more than
64 entries (blank lines are not counted), answers 500 to all three and nothing is written: edit it over ssh. Adding is refused for the
built-in credential as for an SSH key (a name widens who can address the stick);
listing and removing work. Removing the name the browser is using ends that
address, not the session: the stick is still reachable by its IP address.
