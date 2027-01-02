# Design and internals

The rationale, history and implementation detail behind `confd` — the parts
of the project that do not belong in a high-level README. See
[`API.md`](API.md) for the wire contract and [`BUILDING.md`](BUILDING.md) for
build, test and deploy commands.

## Why not just extend the vendor UI

You cannot. `boa`'s application is compiled into `boa`: 98 `.asp` pages driving
**88 distinct `<%` handlers**, plus the `/boaform/` POST endpoints, all linked
against `librtk`, `libmib` and `libomci_api`. External CGI always returns 404 —
`AddType application/x-httpd-cgi asp` dispatches to internal handlers only — so
there is no seam to hook into. The only way to extend that UI is to not use it.

## The idea

**Serve a static page and a JSON API, and let the browser render.** The device
does no templating.

The whole of the device's configuration is ~184 MIB keys plus two indexed
tables, described by a **schema file** rather than by C. The browser fetches the
schema and the values and builds the forms generically, so **adding a key is a
data change** — no new handler, no recompile, no reflash.

That is the one thing the vendor design got wrong, and it is why this is a few
hundred lines instead of 88 handlers.

**The `type` column is what the code that reads the key accepts.** A type is
implemented twice, in `type_ok()` (`src/mib.c`, the one that enforces it) and in
`valueProblem()` (`web/validate.js`, which only tells the user before the
write), and listed in `scripts/check-schema.py`. The two are held to one table,
`scripts/fixtures/validation-vectors.tsv`: an accepted and a refused example of
every rule but three types (`fwdop` and `mac`, which `make check` and
`make smoke` test from lists of their own, and `hex32`, which neither tests), which `make check` runs through the page and `make smoke` posts to
the daemon. The inputs that are not config keys (the password, an ssh key, ping,
the MIB browser, the upload) have a rule in each layer in the same way, and
their rows are in the same table. Beside `int`, `mac`, `hex32`,
`hostport`, `ascii14`, `ascii4`, `fixedme`, `tzstr` (a POSIX TZ string: at most 64 characters of letters, digits and `+ - , . / :`, a zone name of three or more letters first, then an offset; `POSIX_TZ_STRING`, empty is UTC) and `string` there are: `ipv4host` and
`netmask` (an address and a mask the kernel will put on an interface, because
`network.sh` re-reads them at every boot and a refused one leaves the stick with
no way in), `gponsn` (four characters and eight hex digits, what the kernel
`gponsn` verb takes), `hex20` (exactly ten bytes of PLOAM password; the kernel
reads a shorter value as literal text), and `strN` (printable ASCII, at most N
characters, the width of the field the OLT reads the value into; omcid answers a
longer value as absent). The plain types are bounded too: `int` is at most ten
digits and 4294967295, `ipv4` has no leading zeros, `string` is printable ASCII
of at most 255 characters (the longest stock value is 191), and none of them
may hold a quote, `<` or `&`, which `flash set` refuses. `hostport` takes a
name of 1-63 character labels, or a whole IPv4 address. `ipv4list3` (the
odi-only `DNS_SERVERS`) is one to three IPv4 addresses separated by single
spaces, none twice; empty clears it. Every IPv4 literal of `DNS_SERVERS`,
`NTP_SERVER` and `SYSLOG_SERVER` must be reachable at the write: on a management
subnet (the second while it is on, the management VLAN network while the VLAN is
configured), or covered by a `LAN_ROUTES` destination
(`default` covers all), and never the address of the stick or the network or
broadcast address of a subnet; a host name is accepted only while the
effective `DNS_SERVERS` is not empty (`server_refusal()` in `src/routes.c`,
`serverProblem()` in `web/validate.js`). A later change of routes, addresses
or DNS servers that strands a stored server is never refused, as it could lock
the user out of fixing the addresses: the Config page warns under the field. While
`/etc/config/lan-ip` exists (`lanip_override`) the management subnets cannot be
judged and nothing is refused on subnet grounds (`mgmt_judgeable()`,
`mgmtSubnets()`); the 0.x, 127.x and 224-and-up range check still holds, for
`NTP_SERVER` and `SYSLOG_SERVER` too. A `LAN_ROUTES` list the daemon would
refuse covers nothing. With the address trial a Save never carries the
management addresses or routes (they go to the trial and are stored on Keep),
so the daemon judges a server against the stored ones and the page does too
(`serverProblem()` reads them from `S.VALUES` while `netaddrActive()`).
`DNS_SERVERS` is judged as it will be after the request, so a name saved beside
a `DNS_SERVERS` value that is itself refused does not count on it. `vlanid` (the odi-only
`MGMT_VLAN`) is 2 to 4094 with no leading zero, or 0 or empty for off; `mcastvid`
(`OMCI_MCAST_VID`, `VLAN_MANU_OUTER_VID`) is 2 to 4094 in digits only, leading zeros allowed, at most 7
characters, or empty for off, as omcid reads it (`mcast_vid_parse()` in `src/mib.c`,
`mcastVid()` in `web/validate.js`);
`cidr4host` (`MGMT_VLAN_ADDR`) is `a.b.c.d/len` with the first octet 1 to 223 and
not 127, len 8 to 30 and a host address of its network, as `network.sh`
(`vlan_parse`, `valid_host`) reads them, so what the page and the daemon accept is
what the firmware keeps (`mgmt_vid_parse()` and `mgmt_cidr_parse()` in
`src/mib.c`, `vlanVid()` and `vlanAddrParse()` in `web/validate.js`). A value that names
another key is judged with it: the VEIP slot is not 128, and the second
management address differs from the first while it is on. While the VLAN is on the
address is needed (an empty one, or one with no length, is refused on both fields),
its network must not overlap the primary management subnet nor, while
`LAN_ENABLE_IP2` is 1 and the second address is one `network.sh` would use, the
second one (`mgmt_vlan_refusal()`, `mgmtVlanProblem()`); with the VLAN off nothing
of the address is judged beyond its form, as `network.sh` reads it only while the
VID is set. A type the daemon does not know is refused. The types
are chosen by what reads the key, not by the stock value it holds:
`scripts/gen-schema.py` carries them in `TYPE_OVERRIDE`, so regenerating the
schema keeps them.

## Simple and Advanced

The page has two modes. Simple is the start for everyone: three pages, *Home*,
*Settings* and *System*, for a person with one line and one router. Advanced is
the four sections below, unchanged. One button in the header switches, and the
browser remembers it (`localStorage`, `odi-mode`); where storage is missing the
choice lasts for the page. A script in the head sets `data-mode` before first
paint, and `style.css` shows the row of pages of that mode.

The address decides first: `#home`, `#settings` and `#maintenance` are simple
pages, and every address of Advanced (the old names too) opens Advanced,
without changing the remembered choice. Only an empty or unknown address follows
the choice. So a link into Advanced from a banner or a finding works in both
modes, and Back returns. `#system` stays the System section of Advanced, which
is why the simple System page has its own name. The password step, every banner
and the setup wizard are the same in both.

*Home* (`web/home.js`) asks the stick for nothing of its own and judges
nothing. It is drawn from the status poll: the headline and finding of the link
check, the router line, the receive meter, the sent power, the chip temperature,
the time up, the version and the result of the release check. Where a finding
names parts of the protocol, `linkcheck.js` gives a second, plain line for it
(`plain`), beside the words of Status, so there is one diagnosis. Home has no
ONU state names, and the header pill, which has one, is hidden in simple mode.
The headline has the mark of Status with a sign in it, so its state is not told
by colour alone. A router line of several sentences shows its instruction and
keeps the rest under *More*. A raised alarm (`gpon get alarm-status`) is said
in plain words; lost light keeps its own note. The temperature, supply and bias
of the module have no limits on this page, so nothing is said about them.
*Settings* (`web/settings.js`) has three subtabs, each with its address:
*Line* (`#settings/line`, also a bare `#settings`: what the ISP or an old router
hands over, and the model of the old router, closed unless one is stored),
*VLAN* (`#settings/vlan`) and *This stick* (`#settings/stick`: address and
password). One save bar serves the three. It appears once something changed,
names everything that will be saved, and has Discard. A subtab with an unsaved
change or a refused field is marked, and a failed check opens it. The page holds
no rule and no write of its own. The fields and what they write are the ones of
the setup wizard, the save is the save bar of Config (so a new ISP login or
address is tried first), and the password change is the one of System, Access.
Only what was changed is written: an empty field keeps what is stored, and a
VLAN set-up with two tags reads *Set in Advanced* and is left alone. Saving a
model detail turns the ONU identity switch on; stored details with the switch
off are said not to be sent, here and beside the fields in Advanced. The
password is changed first, so a refused one writes nothing else. A new ISP
login, which is tried, and then a new address, which moves the page, are each a
step of their own: after the rest is saved the bar says what is left, with one
button. Edits typed in Config are saved or discarded there: in simple mode its save bar shows only
what a save or the setup answered, and Settings says that changes wait in Advanced.
Where no model detail was written, the switch goes back off. Home links to the
subtab where a thing is set. *System* (`web/system.js`) has three subtabs with no partition or bootloader words:
*Firmware* (version, install, keep or go back on a trial, restart), *Backup* and *Help* (diagnostics,
documentation, bug report, the link to Advanced). It writes nothing of its own: the calls are those of Advanced, and
the backup and restore blocks are the same elements, moved to the page that is up. It offers no settings reset: that
one resets little, and stays in Advanced, which says what is kept and lost. On a trial the *Firmware* subtab has Keep,
so the trial banner is hidden there.

**Installing.** Both pages ask the same question (`askInstall` in `web/firmware.js`), simple mode before the file is
sent and Advanced before a partition is written: what the other partition holds, that it is replaced, that the
settings are stored apart, and what happens when the new version does not start or is not kept. Cancel has the focus.
After the yes, and in simple mode after the upload, the page reads the stick again and writes nothing if the other
partition, or the one running, is not what the question named.
Over the original firmware, or a partition the page cannot tell, it offers a copy first, which is the download of the
whole flash: the daemon has none of one partition. The daemon asks for no flag to write over the original firmware
(it refuses only the running, the committed, the fallback and the armed partition), so this question is the guard.
Simple mode reads the kernel header of `uImage` in the file and sends nothing that is not odi-oss, and starts nothing
that does not read back as odi-oss.

## Tabs

Advanced has four sections, each with subtabs. The location hash names the pair
(`#config/vlan`, `#system/logs`), so a view can be linked, reloaded and
navigated back to; the names the page used before the regrouping
(`#firmware`, `#admin`, ...) still land on their new place. Both levels are
ARIA tablists: arrow keys move between tabs, Home and End jump to the ends.
`#config/LOID` names one setting (`#config/line/LOID` works too): the page
finds the subtab this firmware has it on, opens every fold around it, shows it
also when it has no effect now, and puts the focus in it. Use this form for a
link from a warning, a guide or another view.

*Help* in the header and at the foot of the page leads to `#system/help`. It is a
subtab, not a dialog or a fifth section: it has an address to give someone, it
needs no new modal, and it adds one short word to a header with little room. It
is links only, from one table in `web/tools.js`. To check the guide paths
against a checkout of odi-oss, run
`ODI_OSS=<checkout> node scripts/web-check.mjs`.

- **Status** &mdash; the answer first (see "The answer on Status"), then the
  receive and transmit levels as instruments (see "The look"), the registration
  ladder, the transceiver, the drawing of the stick, forwarding rates, and the
  MAC addresses the switch has learned. A pill in the header repeats the ONU
  state and the receive level on every view, in the colour of the headline
  of that answer, except that a good line with a receive level near an edge of
  the window is yellow there.
- **Config** &mdash; grouped by what someone changing the line thinks about,
  not by the schema section a key lives in:
  - *Line* &mdash; `GPON_SN`, the PLOAM password, the four LOID keys, and the odi-only
    `GPON_KEEP_DISABLE`, `GPON_DYING_GASP` and `ODI_LASER_UNVERIFIED`;
  - *VLAN* &mdash; the six `VLAN_*` keys, `RTK_DEVINFO_SPECVER`, `OMCI_MCAST_VID` and `SVLAN_TPID_8100`
    (`web/config.js`, `GROUPS`);
  - *ONU identity* &mdash; the identity switch, the seven keys it gates (the ones
    whose reader in `settings.tsv` names `omci-identity.on`), and the odi-only
    `OMCI_ACCEPT_REBOOT`, `OMCI_UNI_LOCK`, `OMCI_TCONT_ALLOC_UNSET` and
    `OMCI_GEM_US_RATE`, with `OLT_SW_DOWNLOAD`. Below them, collapsed, *Expert settings*,
    keys that change how the stick presents itself to the OLT: today `OMCI_UNKNOWN_ME_OK`,
    `OMCI_VEIP` (create the VEIP, or none for a PPTP-only ONU), `OMCI_VEIP_SLOT_ID` (the stock
    key, a number from 2 to 254 for the VEIP slot, effective only with bit 256 of
    `OMCI_CUSTOM_ME`, which stays on the Stock keys tab), `OMCI_PRIVATE_ME` (the vendor-private
    entities 350, 370 and 373; a select), the phone keys `OMCI_POTS_PORTS`,
    `OMCI_POTS_SLOT_ID` and `OMCI_VOIP_LINE_REPORT`, and
    `OMCI_FIXED_ME`, the latter edited as a
    table (class, instance, attribute, bytes; `any` for the form that answers every instance;
    `web/expert.js`). Its value is private to the owner: confd never logs it, and the
    diagnostics bundle redacts it;
  - *Network* &mdash; both management addresses, the static routes (`LAN_ROUTES`), the
    management VLAN (`MGMT_VLAN`, `MGMT_VLAN_ADDR`, offered only when the image has it),
    `HOST_PAUSE`, the UNI MAC and `SFP_HOST_DDM` (by its schema section, not `GROUPS`), and the *Host port*
    control for the odi-only `HOST_AUTONEG` (auto-negotiation with the router). Not a
    schema row: the key is `writable=never`, so neither Save nor Restore writes it. The
    control runs `host-autoneg.sh` through `/api/hostlink`: a trial the image reverts by
    itself after two minutes unless Keep arrives over the link being tried, in a dialog
    that counts the window down. A banner on every view says when the image runs
    auto-negotiation although the key is off: the boot fallback (clears at the next boot
    that brings the forced link up), an odi-oss safe-mode boot (the fibre off, and after a
    power cycle the default password for that boot only: confd accepts `admin:admin`,
    without reading or touching `confd.auth`, only when `/var/run/safe-mode` was read whole
    (no read error, under 1023 bytes, no NUL byte) and every `login=` line in it is exactly
    `login=default`, or it has no `login=` line at all; with any other `login=` value, such
    as the `login=stored` the image writes when the stick entered the safe mode by itself,
    the saved credential stays in force, and with `cause=config` beside it a missing
    `confd.auth` refuses every login instead of falling back to the default; a flag that
    is not read whole opens nothing) and a past safe-mode boot not yet
    acknowledged (Acknowledge runs `safe-mode.sh ack`). A bar of its own says when the
    config store was recreated from the image defaults at boot (Acknowledge runs
    `config-reseed.sh ack`). Under it, the **link mode**
    of the same port (odi-only `HOST_SERDES`, `writable=never` too): Fiber 1G (1000BASE-X,
    the default and the most compatible), 2.5G (2500BASE-X, which runs with
    auto-negotiation off), HiSGMII or SGMII (1G, no negotiation), a trial of the same kind
    through `host-serdes.sh` (the dialog is shared; its Keep and Revert run that script's
    `confirm` and `revert`). The help says what a wrong mode costs: the stick is
    unreachable until the trial reverts by itself, after 120 s. While the mode is not
    Fiber 1G the image refuses an auto-negotiation trial, so that control is disabled and
    says it is not applicable. The status rows show the host link as the image reports it
    and where it read it (the port link in Fiber 1G, the link sync in the other modes),
    from the script's `status`, which the page asks for after it is up because it forks.
    In SGMII the auto-negotiation row says it is not applicable. A firmware that does not
    know the picked mode changes nothing, and the page says to update it;
  - *Services* &mdash; `SYSLOG_SERVER`, `NTP_SERVER`, `POSIX_TZ_STRING`, `DNS_SERVERS`, the
    snooping keys `IGMP_SNOOPING`, `IGMP_PON_DROP` and `MLD_SNOOPING`, and `GPON_MCAST_DROP`.
    The device name `ODI_DEVICE_NAME` is on System &gt; Access, not here;
  - *Stock keys* (was *All settings*) &mdash; on odi-oss, the stock keys this
    image does not act on, read-only, for inspecting what a backup carries. On a
    stock-based image this subtab is *All keys*: all 184, editable, with the
    `OMCI_CUSTOM_*` bitmasks decoded.

  The grouping is a table in `web/config.js` (`GROUPS`); a key it does not name
  still appears, under the subtab its schema section maps to, or under *Other*.
  On a stock-based image the editable subtabs hold the 23 keys the line
  profiles in `odi-sandbox` carry.
- **OMCI** &mdash; *Services*, what the OLT actually provisioned, in sentences;
  first the service lanes, what the stick does to the VLAN tags of each service
  and what to set on the router;
  *Topology*, how those entities connect, drawn from their pointers (T-CONT,
  GEM port, interworking TP, 802.1p mapper, bridge port, bridge, UNI, and
  the VLAN tagging rules in words), with
  what no path uses and any pointer to a missing entity called out; *MIB
  browser*, the same thing unedited: every table, its entities, and each
  entity's attributes; and *Phone*, the phone lines the OLT provisioned, from
  `omcicli voip`, masked until *Show secrets* asks for the password again
  (`POST /api/voip/secrets`).
- **System** &mdash; *Firmware* (both partitions, what each one holds, image
  upload and write, the one-shot trial boot, and putting one partition back from
  a whole-flash file); *Access* (the device name, this page's
  credential, *Locked out? The safe mode*, a closed-by-default
  help block with what the odi-oss recovery boot is, how to leave it and how to
  enter it, the fibre status on the sign-in page, the stock SSH login on a
  stock-based image only, SSH keys and host names); *Backup &amp; reset*; *Logs &amp; tools* (the kernel
  log, the diagnostics bundle, ping).

Which keys are editable is data: `schema/settings.tsv` when the image has it,
the `common` column in the schema when it does not.

### Settings rows

A row is the label, one line of help, and a *Details* disclosure on the left;
the control and its cost on the right (stacked, control first, on a phone). The
one line is the first sentence of the `meta.tsv` help, which says what the key
is. The rest of that help, the `settings.tsv` note (why it costs what it does),
the accepted values, who reads it and what it used to be are behind *Details*.
A sentence already said is not said again: the two files were written apart
and the page used to print several explanations twice. What is wrong *now*, a
stored key that the firmware is ignoring, stays visible. That the identity
switch is off is said once, by the switch above the rows it is about, and again under
a field while it holds a change that the OLT will not see.

**Rarely needed.** A key with `rare` set in `settings.tsv` is in a closed fold
at the end of its subtab, `Rarely needed (n)`, on an image with that table. It
stands above the fold as soon as it says something: a value other than the
default, a change not saved yet, a value confd withholds, or its name in an
open warning or in the answer of a save or a restore. Closing the fold brings
out what was changed in it. The places are decided when a Config view opens
and when the fold closes, never in between, so no row moves while somebody
edits. A key that a new user may have to fill in (the line login, the VLAN
question, the addresses) is never `rare`.

**No effect now.** A row whose `depends` is not met is left out while it holds
nothing, and the setting it waits for names it under its field. One with a
stored value stays, locked. The VLAN keys are the question of their subtab
instead (`web/delivery.js`).

**Empty fields.** The field says what the image does without a value (`empty`
in `settings.tsv`) and the accepted range. Without that column it says the
range only: never a guess. A value withheld until the reboot says so.

The search on *Stock keys* also finds the editable keys, as links to them.

A save that fails names each setting by its label, as a link to `#config/KEY`
(`failedLine()` in `web/save.js`): the subtab opens and the field takes the focus,
through the same route as the search results. A key written with another one
(`LOID_OLD`) links to that one; a name with no control on the page stays a key name.

### The cost of a change, drawn the same way everywhere

The four apply classes are the core information of this UI, so they have one
visual language: a badge with one to four bars, rising with what the change
costs, in the class colour (green LIVE, blue SERVICE RESTART, yellow
INTERRUPTS INTERNET, red REBOOT). The same badge is beside each key, in the
sticky save bar (`3 changes`, then `2 interrupts internet`, `1 live`), on the
buttons that apply a change, and the same bar count heads the confirmation
dialogs. A subtab label carries the number of unsaved changes on it.

### The banners

While no password is set the page is the password form and nothing else
(see "Saying so is what makes it defensible"), so there is no banner for it.

A **trial boot** is a different thing and looks it: a full-width band in the
sticky header, on every view, for as long as U-Boot would boot another
partition next -- `sw_commit`, in either copy of the redundant environment,
naming a slot other than the running one. It says only that this image is
not committed and which partition the next reboot returns to -- what that
partition holds is on System > Firmware, not claimed in the band, since it is
not always the stock firmware -- and offers *Commit to this image*, which is the existing
`action=commit`: `nv commit <slot>`, which refuses a slot that is not the
running one and writes both environment copies, read back, followed by
`slot-state.sh`, which rewrites `/var/run/odi-slot` so the exporter's
`gpon_uncommitted` and the login notice follow the commit instead of waiting
for a reboot. The stock `nv` has no `commit` verb, and there confd falls back
to a plain `nv setenv sw_commit`, one copy. It cannot be dismissed. When only
the fallback copy disagrees the band says so.

**A partition back from a whole-flash file.** The file is 8 MiB, and neither
`/tmp` nor the upload limit holds that, so the browser cuts the kernel and root
filesystem of one partition out of it (`web/slotfile.js`), drops only the erased
`ff` tail of each, and sends them as a tar of `uImage` and `rootfs`. The stick
then runs an ordinary write: the same route, `fwu_starter.sh` and `fwu.sh`, so the
refusals (running, committed, fallback and armed partitions), the board check,
the read-back and the write order are the ones of any update. The archive
carries no flasher and no checksums: `fwu.sh` is the copy in the image, and it
checks the kernel and root filesystem headers with `nv imgcheck` before it
erases. The page checks the same for what it shows, and offers only the
partition not running as the target. Bootloader, environment and config
partition of the file are never read by the page beyond choosing those two
parts, and never sent.

A **reboot** (System > Firmware *Reboot*, or *Reboot now* in the save bar)
is followed in a modal dialog with a progress bar, since nothing on the page
works until the stick answers again. The stick cannot report progress while it
is down, so the bar is the time gone against a measured reboot (61 s from the
request to confd answering, on a DFP-34X-2C2 with v1.14.0-beta.2; the bar
assumes 70 s and waits at 95 % past it), and the words are what a probe sees
every 2 s: *Shutting down* while the stick still answers, *Starting up* once it
does not, then a reload of the same view, which lands on the sign-in page
because the session ended with the old confd. The probe is a no-cors `GET
/login.js` with no credential, so any HTTP answer counts and an opaque 401
never trips the session watcher. The status poll stops meanwhile. A stick still
answering after 60 s, or silent after 5 minutes, gets a sentence and a *Reload*
button; after 15 minutes the page stops asking.

The same striped band carries four more states, because in each the image
changed what runs without being asked, and none may go unseen: an odi-oss
**safe-mode boot** (the fibre off; the default passwords for this boot only when a
power cycle led into it, the saved ones when the stick entered it by itself after
watchdog resets or with an unusable config partition, and the bar says which; it
also says when the boot reboots by itself, which Acknowledge holds off, and
promises nothing about the boot after it), a
**safe-mode record** (a safe-mode boot happened and nobody has acknowledged it;
it stays until someone does), a **recreated config store** (odi-oss
`config-reseed.sh` found `lastgood.xml` or `lastgood_hs.xml` missing at boot,
an erased config partition, and installed the image defaults with the serial
number and PLOAM password empty, so the PON stays down until they are set; the
record `/etc/config/config-reseeded` stays until acknowledged), and the **boot fallback** (`HOST_AUTONEG` is off
but this boot found the forced link down and runs auto-negotiation to stay
reachable; the setting is kept) and its SerDes twin (*Host mode fallback.*: `HOST_SERDES` is
not Fiber 1G, this boot saw no link in it and runs Fiber 1G; the setting is kept). They come from `/api/hostlink` and stack under the trial bar at the same width. Each is one
short line that starts with a bold head (*Safe mode.*, *Settings recreated.*, *Host link fallback.*, *Host mode fallback.*);
the long explanation is on System > Access, under *Locked out? The safe mode*.
The safe bars link to *Details* (System > Access) and offer *Acknowledge*
(`safe-mode.sh ack`); the fallback bar links to the Host port settings and has
no button: it goes by itself at the next boot that brings the forced link up. The
recreated-store bar names the recreated files, says the serial number is empty when
`lastgood_hs.xml` (which holds it) is among them, has buttons to Config > Line and to System >
Backup & reset, and offers *Acknowledge* (`reseed-ack`, which runs `config-reseed.sh ack`);
an image without the script never writes the record, so never shows the bar. The safe-mode record's `cleared=` is a
comma-separated list of the keys the safe mode removed (`HOST_AUTONEG`, `HOST_SERDES`,
`OMCI_UNI_LOCK`, with `failed` in place of one whose removal did not read back), or
`none`, and the bar names what was cleared. The text is built by a pure
function (`bannerText` in `web/hostlink.js`) that `make check` drives with
fixtures.

### The chip temperature

The SoC has a temperature sensor, which the odi-oss kernel exposes as the hwmon
device `rtl9602c_soc`, with a warning limit and a critical limit and an alarm
flag for each (95 and 110 degrees by default). `/api/status` carries it as
`chip_temp`, read by confd from plain files: no fork, no change to the diag scrape,
and the page needs no second request. confd finds the device by its `name`
among `hwmon0` to `hwmon7`, because the number depends on what registered first,
and emits a member only for a file that exists and holds a plain integer, so an
older image shows less and a stock image shows nothing.

Status shows a *Chip temperature (SoC)* row in its own *Stick* block, under Transceiver: the chip is the stick, not the optics module, and a hot chip beside the transceiver's *Alarms: All clear* would read as a contradiction. At the
warning alarm the row turns to a warning and says *above the warning limit
(95 °C)*; the page keeps no limit of its own and quotes the ones the stick
reports. At the critical alarm a red band in the header, on every view, says
*The chip is very hot (112 °C, limit 110 °C). Check the airflow around the
router's SFP cage.* It cannot be dismissed and goes when the kernel clears the
alarm. The help under the rows says what the number is worth: the sensor scale is
not verified against a reference, the limits are set high on purpose, and nothing
is shut down automatically.

### The new-release notice

When a newer odi-oss release exists the sticky header carries one more band, in
the accent colour rather than the warning stripes: *odi-oss v1.13.0 is
available. This stick runs v1.12.0.*, with *What changed* and *Dismiss*. It is
the only band that can be dismissed, and the dismissal is remembered per
version (the newest tag dismissed, in `localStorage`): a later release brings
it back. *What changed* opens a dialog with the notes of **every** release newer
than the running one, newest first, each with its tag, date and a link to its
GitHub page, and a pointer to System > Firmware. Nothing is downloaded or
flashed from it. When newer releases are left out (more than ten, or the
fetched page of thirty was full and the running version is older than its
oldest) the last line, a link to the full releases list, says "N older releases
not shown" or, when the count is unknown, "Older releases not shown".

**The check is the browser's, never the stick's.** Nothing on the stick reaches
out and nothing outside reaches in; the page asks
`https://api.github.com/repos/AndreZiviani/odi-oss/releases` itself
(`web/updates.js`), without credentials and without a Referer, so GitHub sees
the address of the browser and nothing else. confd's CSP has no `connect-src`,
which is what allows it. For the notice, at most once a day per browser: the list (tag, date,
page link, capped notes, image checksum) and the time of the attempt are kept in `localStorage`,
and a failed attempt (offline, rate limited, an answer that is not a list)
counts as the day's attempt, silently. Storage that is absent or throws means
once per page load and nothing remembered. Cached releases are judged against
whatever the stick runs now, so a flash does not cost another request.

**What is offered.** The running version (`running` in `/api/firmware`) must be
a release tag, `vMAJOR.MINOR.PATCH` with an optional `-prerelease`; a local build
named anything else gets no notice and no request for one. Releases compare by
semver precedence (`1.13.0-beta.1` is older than `1.13.0`). Drafts are ignored.
A pre-release is offered only to a stick already running one; a stable stick
sees stable releases only.

**On by default, one switch for every browser.** System > Firmware, *New
releases*, says plainly that when on the browser contacts api.github.com and
GitHub sees the visitor's address. The state is a file on the config partition,
`/etc/config/update-check.off` (present means off), created and removed by
`POST /api/switch name=update-check.off&on=1|0`, the same allowlisted switch
route as the identity switch, and reported under `switches` in `/api/firmware`,
which the page already reads. No odi-oss key: the image reads nothing of it. The
file survives reflashing; a factory reset erases it, like `confd.auth`, and the
notice is on again.

**Is an upload a published file.** After an upload, System > Firmware compares
the SHA-256 confd answered with the `digest` GitHub gives for the `<tag>.tar` of
each release in that list, pre-releases included. It is under the same switch:
off, nothing is asked. A match in the cached list needs no request; otherwise the
list is read again, once per upload, also on a local build. The list is one page
of 30: when it is full the page says only that none of the 30 newest match. A
release with an image but no usable digest stops the page from saying that none
match. It is a note, never a refusal, and it does not say who made the file.

**The notes are untrusted markdown.** They are parsed into a small model
(headings, bullet lists, paragraphs, `code`, bold, links) and built with
`createElement` and `textContent`; nothing from them goes near `innerHTML`.
Links are made only for `https:` URLs without a login in them, and open with
`rel="noopener noreferrer"` in a new tab; HTML, images and other schemes stay
text. The size is capped (the kept notes per release, the blocks shown, the
releases listed). `make check` drives the version rules, the daily limit,
storage that throws and a hostile body.

## Two images, two relationships to `boa`

The vendor firmware ships its own web server, `boa`. What `confd` does next to
it depends on which image it runs in:

- **On the stock/OEM firmware**, `confd` runs *alongside* `boa`, on its own
  port. It does not replace it, and does not try to.
- **On the odi-oss image**, `boa` is gone entirely, and `confd` replaces it,
  serving on port 80.

The sections below that say "on the odi-oss image" / "on a stock-based image"
follow from this split.

## On the odi-oss image

odi-oss replaces the stock userland, and acts on 26 of the 184 stock keys (the 24
with a row in `schema/settings.tsv`, and bits 64 and 256 of `OMCI_CUSTOM_ME` and bit 1 of
`OMCI_CUSTOM_MCAST`)
besides keys of its own; the other 158 are still in the store because the config
partition is shared with the stock firmware in the other slot. `schema/settings.tsv` is that image's own
answer to "what does this key do here": its apply class, the action that
applies it, the key it is written with, who reads it, and why it costs what it
does. Its presence is what switches the page into this mode; `docs/SETTINGS.md`
in odi-oss is the prose version and the source of truth.

| class | meaning | action | keys |
|---|---|---|---|
| **LIVE** | at once | `apply.sh network`, run straight after the save; `apply.sh omci-live` for the VLAN keys and `RTK_DEVINFO_SPECVER`, also run straight after the save (omcid rereads the store on SIGHUP and rebuilds the connections in place, the ONU stays in O5; with an identity change saved and not applied it applies nothing, and the page offers *Apply now* for both); `apply.sh sfp`, `pause`, `mcast`, `tz` and `mgmt-vlan`, each straight after the save; `none` where the daemon reads the key each time it uses it | `LAN_IP_ADDR`, `LAN_SUBNET`, `LAN_ENABLE_IP2`, `LAN_IP_ADDR2`, `LAN_SUBNET2`, `LAN_ROUTES`; the six `VLAN_*` keys; `RTK_DEVINFO_SPECVER`; `OMCI_MCAST_VID`; `SFP_HOST_DDM`; `HOST_PAUSE`; `GPON_MCAST_DROP`; `POSIX_TZ_STRING`; `MGMT_VLAN`, `MGMT_VLAN_ADDR`; and, with action `none`, `OLT_SW_DOWNLOAD`, `OMCI_ACCEPT_REBOOT`, `OMCI_UNI_LOCK`, `OMCI_TCONT_ALLOC_UNSET`, `OMCI_VOIP_LINE_REPORT`, `ODI_DEVICE_NAME` |
| **SERVICE RESTART** | internet stays up | `apply.sh syslog` / `apply.sh ntp` / `apply.sh dns` / `apply.sh igmp`, run straight after the save (apply.sh kills the daemon, busybox init respawns it, bounded by `APPLY_TIMEOUT_MS`) | `SYSLOG_SERVER`, `NTP_SERVER`, `DNS_SERVERS`, `IGMP_SNOOPING`, `IGMP_PON_DROP`, `MLD_SNOOPING` |
| **INTERRUPTS INTERNET** | drops while the line reconnects | `apply.sh omci`, offered as *Apply now* behind a confirmation (omcid deactivates the ONU, clears its MIB and ranges it again, in the same process) | `GPON_SN`, `GPON_PLOAM_PASSWD`, the four `LOID*`, `OMCI_SW_VER1/2`, `GPON_ONU_MODEL`, `OMCC_VER`, `OMCI_VENDOR_PRODUCT_CODE`, `ONU_HW_VERSION`, `ONU_VENDOR_ID`, `OMCI_UNKNOWN_ME_OK`, `OMCI_FIXED_ME`, `OMCI_VEIP`, `OMCI_VEIP_SLOT_ID`, `OMCI_PRIVATE_ME`, `OMCI_POTS_PORTS`, `OMCI_POTS_SLOT_ID`; `ODI_OWN_LINE` when it goes off (see "Own line settings") |
| **REBOOT** | from the next start | *Reboot now*, behind a confirmation that names the slot it comes back on | `ELAN_MAC_ADDR`, `GPON_KEEP_DISABLE`, `GPON_DYING_GASP`, `ODI_LASER_UNVERIFIED`, `OMCI_GEM_US_RATE`, `SVLAN_TPID_8100` |

The lists are `schema/settings.tsv` as it stands, and `make check` holds each class to its action; a key added there belongs in this table too.

The action, not the class, is what the daemon reports in `needs`; a batch that
needs `omci` also carries `"interrupts"`: false when every key in it is class
live (the page applies it at once, nothing drops) and true otherwise (the page
offers *Apply now* behind the confirmation). The first runs `apply.sh
omci-live`, the second `apply.sh omci`: both signal omcid, which compares the
store with what it runs and rebuilds in place or re-registers, and omci-live
does not re-register for a changed identity. It does re-register an ONU the
apply before left off the line (a failed activation), and says so
(`reregistered`). An apply that fails offers itself again: the value is stored
by then, so a second save would write nothing and offer nothing.
Restore and Reset offer the same two, by what they changed (`omciCost()` in
`web/save.js`): the VLAN keys alone go as `omci-live`.
It also knows the three mask bits omcid reads, which have no settings row.

The class is what APPLYING costs. What a VALUE does to the service is a second
question, and a live key is where it bites: a VLAN save applies at once, the
ONU stays in O5, and a tag the OLT does not accept stops the traffic with every
light green. So the page says it three ways:

- **In the option label**, where the choice is made: a value that can cut the
  service says so (`VLAN_MANU_MODE` "0 — Router tags (transparent): service
  stops unless the router tags", `VLAN_CFG_TYPE` 0 the same,
  `OMCI_UNKNOWN_ME_OK` 1), and one that cannot says that too where it is not
  obvious (`OLT_SW_DOWNLOAD`: the service is not touched).
- **In the first sentence of the help**, the one shown without opening Details:
  the service VLAN ID, the serial number, the PLOAM password, the LOID.
- **In a confirmation before the save**, headed as a Live change, whenever the
  batch would stop the stick tagging, start it, or move it to another VLAN
  (`vlanRisk()` in `web/state.js`, from the same gating omcid applies: config
  mode 1, manual mode 1, a VLAN ID and a priority). Declining writes nothing.

A save that goes as `omci-live` also applies a VLAN change stored before and not
applied (a failed apply, a restore without its *Apply now*, `flash set`), so the
page asks omcid first (`waitingRisk()` in `web/delivery.js`) and says it in the
same confirmation, only when one waits. omcid compares the store with what it runs, as
numbers, and names the keys on the `not applied` line of `omcicli vlan`. The keys
the save itself writes are left out, and those the stored choice does not read (a VLAN ID under the rules of
the OLT). `SVLAN_TPID_8100` is never on that line: only a restart applies it. The
answer counts when it is whole and the firmware has the outer VLAN: an omcid
before odi-oss v1.19.0 has no such line, and the question itself made it load the
store. What the change does is said from the values read again then, since another page or `flash set` may
have stored it. Without a certain answer the page says *If a VLAN change waits too*.
A save that was to interrupt the internet asks nothing first. When the stick refuses the key
that does, the rest is live and gets an *Apply now* with the same text.
The review of the setup wizard asks and says the same, and its *Apply* waits for the answer.
Restore and Reset always say it that way: their text stands beside a button that
may be pressed much later.

An identity key omcid reports only while the identity switch is on changes
nothing on the line while the switch is off: omcid finds no difference and
does not re-register. The page does not charge for it then: no badge count in
the save bar, no *Apply now*, and the row says so.

What the page does differently there:

- **Only keys that work are editable.** A key with no settings row is shown on
  the Stock keys subtab, read-only. `/api/config` still accepts every schema key,
  because a restore must write all of them back, and answers `"stock":true` for
  a key nothing here reads.
- **`/api/config` lists the actions a save needs**, `"needs":["network","omci",
  "reboot"]`, and whether `omci` drops the fibre service (`"interrupts"`). The
  daemon still applies nothing on its own; the page runs the live ones
  (network, and omci when nothing in the batch interrupts) and offers the rest.
- **`LOID` is written with `LOID_OLD`** (and the password with its `_OLD`),
  because the OLD value wins whenever the two differ, on omcid as on the stock
  firmware; the `pair` column says so and the `_OLD` rows are read-only.
- **The ONU identity switch.** omcid reports `OMCI_SW_VER1/2`, `GPON_ONU_MODEL`,
  `OMCC_VER`, `OMCI_VENDOR_PRODUCT_CODE`, `ONU_HW_VERSION` and `ONU_VENDOR_ID` only while
  `/etc/config/omci-identity.on` exists; off, it answers what it always has.
  A stick commonly ships with the stock values already stored in all five, so
  reporting them by default would change what the OLT sees. `POST /api/switch
  name=omci-identity.on&on=1|0` toggles it (an allowlist of four names: the
  setup marker, "The setup wizard", the release notice switch, "The new-release
  notice", and `login-pon-state.on`, the fibre status on the sign-in page), and `/api/firmware` reports it under `switches`.
  While `ONU_HW_VERSION` or `ONU_VENDOR_ID` is empty, its row offers what the
  stock store holds for it (`HW_HWVER`, `PON_VENDOR_ID`) with a button that
  fills the field: an edit like any other, so nothing is stored or reported
  before a save. The row also says that a line that already works does not need
  it, and when the OLT is told. Not offered: a value the key would refuse, the stock defaults
  (`RTL960x`, `RTKG`), a vendor id
  the serial number already gives, and anything on a stock-based image, which
  reads its own keys.
- **Firmware write runs in the background.** odi-oss `fwu_starter.sh` checks
  the slot is the inactive one and `fwu.sh` against its md5, starts the flasher
  detached, and returns; `/api/firmware` carries `write` (`state`, `slot`,
  `rc`, and the tail of the flasher log) and the page follows it.
- **Reset** merges `/etc/config_default.xml` into the service store: the four LOID
  keys, `DEVICE_TYPE`, `DUAL_MGMT_MODE` and the `OMCI_CUSTOM_BDP`, `_ME` and `_RDP`
  masks go back to their defaults (which clears bits 64 and 256 of `OMCI_CUSTOM_ME`,
  the two omcid reads), nothing else moves.
- **The MAC table is read on both firmwares.** odi-oss `diag` walks the
  switch L2 table itself and answers the same `l2-table get entry address
  valid` the stock diag does, under the stock header words; its rows also say
  whether they are a learned address or a multicast group (`Type`, `Ports`),
  and the page shows a group with its member ports.

## Own line settings

Both firmware slots read one settings store. With `ODI_OWN_LINE=1` odi-oss keeps
its own copy of `OMCC_VER` and the four manual VLAN keys (odi-oss
`docs/SETTINGS.md`, "Own line settings"). The switch is a row on Config > VLAN,
folded with the rarely needed ones while it is off, and shown only when
`/api/firmware` says `own_line` (a key that was never set is in no dump).

- Turning it on copies the values in force, so nothing is applied. With any of
  the five in the same Save or restore, it is written first, in a request of its
  own: refused or unanswered, the values after it are not sent, because they
  would reach the stock firmware. The page names what was not written.
- Turning it off brings back the shared values, which nothing on the stick
  shows before the write. A Save that turns it off and changes one of the five
  is refused: the page judged that change against the own values. A restore
  that turns it off writes all five of the file, also those equal to the own
  ones, so the stock firmware gets them, and the review says so.
- Off is an omci apply. With the identity switch on it is *Apply now*, which
  drops the line only if omcid has to register again. With the switch off omcid
  compares no OMCC version, and `apply.sh omci-live` runs with the save.
- The action of `settings.tsv` is `omci`; confd leaves it out of `needs` when the
  value written is 1.
- `flash all` prints the own values in place of the shared ones while it is on,
  so a settings backup made then does not hold the values of the stock firmware.

## What does your router send

Config > VLAN asks one question in place of the rows of `VLAN_CFG_TYPE`,
`VLAN_MANU_MODE`, `VLAN_MANU_TAG_VID`, `VLAN_MANU_TAG_PRI`, `VLAN_MANU_OUTER_VID`
and, with two tags, `SVLAN_TPID_8100`. It is for the whole line: the firmware has
no key for one service. The code is `web/delivery.js`; the choice of a set of
values is `vlanChoice()` in `web/state.js`.

| choice | type | mode | VLAN ID | outer VLAN | `SVLAN_TPID_8100` |
| --- | --- | --- | --- | --- | --- |
| Automatic, the stick follows the OLT | 0, or what is stored when not 1 | kept | kept | empty | 0 when it leaves two tags, else kept |
| Untagged, the stick adds the VLAN | 1 | 1 | typed | empty | 0 |
| Tagged with the VLAN, the stick passes it on | 1 | 0 | kept | empty | 0 |
| Tagged, and the stick adds an outer VLAN | 1 | 0 | kept | typed | 1 |
| Untagged, the stick adds both VLANs | 1 | 1 | typed | typed | 1 |

The priority goes in every tag the stick adds; one above 7, or none, is stored
as 0, as the image reads it. A choice is a set of edits like any other: only the
keys that differ are staged, nothing is written before Save, and going back to
the stored choice drops them. Numbers typed under one choice come back with the
next one that uses them. Values no choice writes still read as one: any type but
1 is the rules of the OLT, any mode but 1 is the router. Two tags stored without
`SVLAN_TPID_8100`, or type 1 with it and no outer VLAN, say so, with a button
that stages the value that fits.

- The two choices with an outer VLAN are off, with the reason, on a firmware
  without the key (`outer_vid` of `/api/firmware`). They are marked experimental.
- The drawing of a choice is the frame on both sides of the stick, with the tag
  boxes of the service lanes, and follows the numbers while they are typed.
- **In force** is what `omcicli vlan` says (`/api/omci?cmd=vlan`), never worked out
  from the keys. It is read when the view opens, after an apply, on *Read
  again*, and with the status poll (20 times at most) while the answer is from
  before the OLT set up the line, as after a restart.
- "The OLT set up no service on VLAN n" needs proof (`onlyVids()`): every bridge
  port to a GEM port (class 47) has a class 84 filter with a full list and a
  forward operation that passes only what is listed. Anything else says nothing, and so does
  a line in O5 for less than a minute, where the OLT may still be writing the MIB.
- After a saved change the tracker of the link check starts afresh on the frame
  counts the page polls anyway: waiting for the router to send, sent and answered,
  or sent and not answered for three minutes. A router that sends nothing is
  waited for; one whose broadcasts reach the stick while nothing leaves on the fibre is told that the choice does not
  fit. A change that takes a restart starts over with the page after it.

The keys are checked together on the page only (`vlanPickProblems()`): the daemon
takes them one by one, as a restore in parts has to pass.

## The service lanes

The first card of OMCI &gt; Services answers the question people with VLAN
trouble have: what do I set on the router? One lane a service, three columns:
the tags and the GEM port on the fibre, what the stick does to the tags each
way, and what the router sends and gets. A sentence under its title says what to
set, before the drawing.
It is in Services because that tab already read the same answer, and it took the
place of the table that card showed, which is now folded inside it with the raw
text. Config &gt; VLAN links to it. The code is `web/lanes.js`; `buildLanes()`
and `laneWords()` are pure.

- **The source is the rules omcid installed** (`omcicli services`), not the MIB.
  A manual tag, a refused table or a setting makes the two differ, and the tables
  in the fold below the lanes already say what the OLT asked for.
- **Nothing is guessed.** A rule whose fields do not settle what it does is a
  lane of its own that shows the line as printed. The list has no priority and no
  frame type: a rule known to be for one priority, and a discard, which may be, say so,
  and two lanes for the same frames say that this is what may tell them
  apart. A lane is titled by its VLAN, never "Internet" or "TV".
- **Two tags**: coming down the switch compares the outer tag alone, so the rule
  back says `tagged` for the inner one. It joins every lane whose way up it
  undoes, with a note that only the outer tag is compared.
- **Multicast** is a lane whose GEM port a multicast interworking TP (ME 281)
  points at. "The priority picks the GEM port" is said only when every rule of
  that split compares a priority in `omcicli dump conn`. Both are read only when
  a rule calls for them, after the list and `omcicli state`, when the tab opens
  or on *Read again*. None of this is polled.
- **The upload limit** is the peak rate (PIR, bytes/s) of the traffic descriptor
  (class 280) that the GEM port CTP of the lane names for the way up. ME 268 is
  read before the lanes and not again for its table when the fold is open, so the cost is one request
  for ME 280, and only when a GEM port names one. No limit is said for a peak of 0
  or one past the fibre (1244 Mbit/s). Whether the stick applies it is the stored
  `OMCI_GEM_US_RATE`, said once under the lanes. The lane names the GEM port, as
  two lanes on one port share its limit. When every limit of the line is under 20 Mbit/s the lane adds the same number read as kbit/s: up to
  2.5 Gbit/s, it is a rate a GPON OLT would set. A larger one shows that the OLT
  writes bytes/s.
- **The rates** (*Download*, *Upload*) are the bytes of `/proc/odi_gpon/flows`, which
  `/api/flows` passes on: a copy of the totals the driver keeps, so reading it takes no
  count away, and no fork. They are read once before the lanes are drawn, and then every
  10 s while the lanes are on screen in a tab that is shown. The browser subtracts, and
  keeps the last read only. The driver counts once a second, so over ten seconds a figure
  can be about a tenth off, which is why the page says *roughly* and a short interval gives none.
  One request is out at a time, for up to 60 s: confd still answers a read the page gave up, so a
  shorter wait would queue them while it is busy. The figures go at the next tick without an answer.
- A figure needs two reads that belong together (`takeFlows()`): the uptime of the stick grew
  as the clock of the page did, the flows are the same, no total went back, and 7 to 30 s
  lie between. Else the lane says *measuring*. One case is not seen: a flow set up again that
  carried more than its old total before the next read, while no other flow went back. That one
  figure is then too low, never negative.
- The totals are per GEM port. Lanes on the same port show the same number and say
  that it is for all of them. A lane that drops has none, multicast has a download only, and
  a firmware without the file has no line for them at all. The line has its place from
  the start, wide enough for the longest figure, and is not a live region: a screen reader
  reads it when asked.
- **What no lane names** ("the router has to tag what it sends") is said only
  when the whole list was read and every rule in it was understood.
- **States**: not in O5 (with rules left from before, or none); in O5 with
  nothing set up; omcid not answering; a firmware without the list; an answer cut
  short, whose last line is dropped because it may stop inside a number.
- **The drawing**: the fibre is the yellow line and the host side the dashes of
  the Status drawing. An outer tag is a box around the inner one, and a tag only
  one side has is filled; the words beside it say the same, so neither the colour
  nor the fill carries it alone. Under 820 px a lane runs from top to bottom.
- `.lane-router` is the last cell of a lane. A control that changes how a service
  is handed to the router goes at its end; today the view only shows.

## What the OLT asked for

The card under the lanes, from the `omcicli state` answer the lanes read anyway,
so it costs no request. `askedCard()` in `web/services.js` draws it.

- **Refusals are not faults.** A line that works can have some, so the card counts them,
  gives each its class and reason in words, says most are harmless, and has no
  red but for a LOID the OLT did not take. With nothing refused it is one line
  and a fold; with nothing to say at all there is no card. The fold opens by
  itself only in a MIB reset loop that goes on, by the rule of the link check (omcid
  keeps its flag up for a while after). A line that drops out of O5 loops too, so
  the card does not call the last request the cause.
- **Absent is silent, and so is `?`.** `pre-reset`, `olt read` and `loid
  status` are new in omcid: without them the card has no word on them. After a
  respawn omcid prints `?` for what it no longer knows: the card says "and maybe
  more" after the items it has, leaves a bare `?` out, and never says none.
  `no instance` in `unknowns` is left out: those requests got a normal answer.
- **Only what the OLT read by name.** The `upload=` items of `olt read` are
  the same for every OLT that takes the MIB upload, whether it looks at them or
  not, so they are left out.
- **No values.** The same answer has the serial number, so the card has no *Raw*
  and takes only the fields it names. An unknown class is told by count alone:
  `state` does not name it, `omcid-unknown.txt` in the diagnostics bundle does.

## The MIB tabs

The config keys are what this stick **asked for**. The OMCI MIB is what the line
**built**, and when the two disagree the line is right. That distinction is the
whole reason these two tabs exist, and it is the one most "state is O5 but
nothing passes" threads turn on.

**Services** answers six questions in plain language, reading ME 7, 131, 84,
171, 47, 262 and 268. They sit under the service lanes (next section) and the
card of what the OLT asked for, in one closed fold, *The setup with your
provider, table by table*. Each is a run of `omcicli` on the stick, so they
are read only while the fold is open, after the lanes, once for each read of
the lanes: *Read again* leaves the fold as it is and reads them only if it is
open. ME 268 is not read twice in a row: with the fold open it is the answer the
lanes just read. A fold opened later reads it again, as that answer may be old.

- the software version the OLT sees &mdash; the only version string the ISP
  gets, and the one `chk_swver_fix.sh` rewrites at boot
- which OLT is at the other end, decoded from `OltVendorId`
- which VLANs the line permits
- whether the OLT is translating a VLAN, and which of the two to tag
- how the line is bridged: the Ethernet UNI, the VEIP, or both
- what upstream containers and GEM ports exist

Each card is in one of four states and says only what it knows: *reading*;
*could not read* (the daemon failed, answered nothing, or answered `0 rows` for
an entity the ONU always creates itself &mdash; the software images, the OLT-G,
the T-CONTs); *none* (a good read of a table the OLT fills, holding nothing);
or the rows, in sentences. odi-oss omcid has answered `0 rows` for the
ONU-created entities, and the page used to relay that as "the OLT has not
created any", a definite and wrong statement about a line carrying traffic.

omcid prints the vendor format only for the classes something on the stick
parses (256, 131, 84, 171). Every other class comes out in its own shape,
from `cli_row` in odi-oss `src/omci/respond/show.c`: a `268 GemPortCtp 1`
header per row, `    PortID   0fff` attribute lines of raw bytes, and a
`N rows` count. The parser reads both, and turns the bytes into what the
vendor dump would have printed &mdash; a number as `0x..`, a string as its
text &mdash; so the cards need no second code path. The GEM port card used to
miss this shape entirely.

**MIB** runs `omcicli mib get` and shows exactly what it printed &mdash; which is
what a support thread means when it asks you to post `omcicli mib get 84`. It
is three linked panes, as an OMCI explorer is: **Tables** (class id, official name with
the vendor table name under it, and how many entities the last read found), **Entities** of the selected table (id
in hex and decimal, attribute count), and **Attributes** of the selected entity,
parsed or as the lines the device printed for it. On a phone the panes are shown
one at a time, each with a way back.

The table list is every class odi-oss's OMCI model holds (105), each with its
official name: the plugins' own description, which odi-oss spells as G.988 does
where they differ, and the classes the stock firmware lacks (46) or our image
adds (65529). `scripts/gen-mib-classes.py` writes the rows into
`web/mebrowser.js` from odi-oss's `omci_mib.json`, so nothing is typed by
hand. They live in that module rather than a `schema/` file because a new
served file would need a route in `src/http.c` and a place in every asset list
(the image build's `fetch-releases` copies a fixed set of tables). `LargeString`
is two classes (157 and 307), so two rows. The filter matches the class id, the
official name or the table name. Opening a table is one
`mib get` for the whole table; entities and attributes come out of that one
dump, so clicking through them asks the device nothing. Entity counts fill in as
tables are opened; *Count entities* reads every table once, one at a time, only
from its button, and stops on the first answer that says the MIB service itself
has failed (a timeout, or the table listing in place of a table). *Look up*
still accepts a bare class id or name, with an optional entity, because that is
the dialect threads are written in, and it is how to read one entity of a table
too long for the daemon's buffer.

Every table is read by its **class id**, the one thing that tells the two
`LargeString` registrations apart.

**Captured, not queried, and the reason matters: `omcicli get tables` breaks the
MIB service.** It returns zero bytes and leaves every later `mib get` empty
until `omci_app` is restarted. This tab used to call it on load, so opening the
MIB browser disabled the diagnostics it exists to show. `/api/omci` now refuses
that verb outright — a route whose job is reading the MIB must not be able to
break it — and there is a smoke check for the refusal.

Isolated twice from a freshly restarted `omci_app`, with `get sn`,
`get devmode` and `get cflag` harmless in the same run, so it is that one
command rather than the `get` family or the call volume.

The names are also **not** the `/lib/omci/mib_*.so` filenames: 23 of the 81
differ (`AuthSecMethod` against `Authen_Sec_Method`) and some contain spaces.
An unrecognised name produces empty output rather than an error, so the
filename form failed silently and looked like an empty table.

### Two rules these pages are written to

**Read-only.** `omcicli mib set` exists and no route reaches it. The MIB is the
OLT's copy of the service and is rebuilt at every re-registration, so a change
made there survives one reboot and not the next &mdash; a worse answer than no
change at all. Settings that persist live on the Config tab.

**Never invent a meaning.** Where an attribute reads unambiguously &mdash; a
VLAN id is a VLAN id &mdash; it is spelled out. Where it does not, the value is
shown as it came. That is why there is no table of forwarding-operation codes:
the VIDs in the filter answer what people actually ask, and a confident wrong
gloss on a MIB attribute is worse than none. The decoded card also prints the
table name **the device returned**, not the one it asked for, so a wrong class
id shows up as a wrong name instead of a mislabelled card.

### The parser is tested against captures, not against itself

The dump format is not consistent between tables. ME 84 prints `EntityID` and
ME 171 prints `EntityId`, in the same firmware; a table's rows arrive as bare
lines with no key at all. So `scripts/fixtures/omci/` holds **real device
output** and `make check` runs the parser over it. A fixture written to match
the parser would test nothing.

Two of those fixtures came from a support thread on sticks running our own
`V1.0-220923` base. `scripts/capture-omci.sh <user@stick>` dumps every
registered table from live hardware and is how the rest get filled in &mdash;
including the open question of whether this firmware takes a table name as well
as a class id.

## The OMCI_CUSTOM_* bitmasks, decoded

`OMCI_CUSTOM_BDP`, `_RDP`, `_MCAST` and `_ME` are the four least documented
settings on this device. The stick ships with `OMCI_CUSTOM_RDP=4` and upstream
has an open issue from 2022 asking what that means, answered with "no
information on this" (Anime4000/RTL960x#41, and #107 for the VEIP bit beside
it).

They were never opaque. Each bit loads one plugin, and the plugins name the bit
in their own filenames:

```
lib/features/internal/rdp_00000004.so    OMCI_CUSTOM_RDP bit 0x4
lib/modules/features/bdp_00000002.ko     OMCI_CUSTOM_BDP bit 0x2
```

while the feature itself is the function the module **defines**.
`scripts/gen-features.py` reads that out of the ELF symbol table into
`schema/features.tsv`, and the field on the config page decodes the value as you
type it:

```
OMCI_CUSTOM_RDP  4        0x4      ignore_conn_uniNode_check
OMCI_CUSTOM_BDP  258      0x2      ignore_ds_pbit
                          0x100    cf_sfu_report_veip, force_veipRule_to_sfu
```

Three things that only fall out of doing it this way:

- **A bit can carry more than one feature.** `me_00080000.so` defines both
  `treat_cir_of_traffic_descriptor` and `force_meterType_of_trafficDesc`.
- **A bit you set that this image has no plugin for does nothing**, and the page
  says so rather than dropping it silently.
- **The value is decimal.** `flash set` accepts nothing else, so `0x102` stores
  zero. The help text says this now; it used to say "hex bitmask", which was
  exactly backwards.

Reading symbols rather than strings is what makes it exact. An earlier pass took
the string sitting next to `feature_api_register` and reported `printf` as a
feature, because a string table is not a call sequence.

Regenerate when the base changes &mdash; the file describes the image it ships
in, and `build-overlay.sh` copies it beside `keys.tsv`:

```bash
scripts/gen-features.py /path/to/unpacked/rootfs > schema/features.tsv
```

## What a change costs

`schema/consumers.tsv` records who reads each key and therefore what it takes
for a change to take effect. It is **derived from the firmware**, not asserted:
`scripts/classify-apply.py` searches an extracted rootfs for every key and the
class follows from where it turns up.

| class | meaning | count |
|---|---|---|
| `restart:omci` | `runomci.sh` reads it, so restarting `omci_app` rebuilds the command line from it — about six seconds, no reboot | 20 |
| `reboot` | only a boot script reads it, and nothing re-runs those | 5 |
| `unknown` | referenced inside a binary, so *when* it is read is not known | 159, plus the 33 odi-only keys, which nothing in the stock rootfs names |

`unknown` stays unknown rather than being guessed. A reference inside a binary
says nothing about when that binary reads it, and the UI tells you to assume a
reboot — the safe reading. The reader list is shown either way, because "which
program cares about this key" is useful even when the timing is not.

Two false positives were caught before this shipped, both of which would have
told someone "no reboot needed" when there is:

- the table field `VID` matched inside `VLAN_MANU_TAG_VID`, so
  `SW_PORT_TBL[*].VID` was classified `restart:omci` on the strength of an
  unrelated key. The search is word-anchored now.
- `bin/startup` is an **ELF binary** despite the name, and treating it as a boot
  script classified `PON_LED_SPEC` as `reboot` on no evidence.

The corrected `restart:omci` set is exactly the 20 keys `runomci.sh` reads —
two independent derivations agreeing.

Regenerate against an extracted rootfs:

```sh
scripts/classify-apply.py /path/to/squashfs-root schema/keys.tsv > schema/consumers.tsv
```

## Firmware

Shows both partitions, their versions, which one is committed and which is running,
and offers the two actions that matter:

- **Try** arms `sw_tryactive`, which boots that partition **once** with the
  hardware watchdog armed. If the image does not come up, the stick returns by
  itself to whichever partition is committed — no console, no intervention.
- **Commit** writes `sw_commit`, and is a separate decision made *after* seeing
  the trial work. A trial that boots fine still reverts on the next reboot.

Writing `sw_commit` up front instead is what every runbook for this device used
to say, and it makes an unproven image permanent before it has booted once.

**What each slot holds is read off the slot**, not off U-Boot. `/api/firmware`
reports `slots`: the name and build time from the uImage header at the start of
each kernel partition (`k0`, `k1`, found by name in `/proc/mtd`, 64 bytes read
from the mtd device). The stock V1.0-220923 base names its kernel `Linux Kernel
Image`; odi-oss adds the kernel line, `Linux Kernel Image 6.18`. The header is
written by the flash itself, so it cannot drift from the image, where
`sw_version<p>` is only what the last updater chose to record: on a live stick
it named an odi-oss build for the slot that held the stock firmware.

Writing the other slot stays available whatever it holds, as long as it is not
the image the stick goes back to: during a trial, or while the fallback copy
of the environment still commits to it, the slot says so in place of the
button, the command under the upload is left out, and confd refuses the write
(409), as it does when sw_commit, sw_tryactive or the fallback copy cannot be
read. While a write runs, the commands under the upload neither copy nor
write an image: the copy could overwrite the archive that write reads. When the slot holds the
stock firmware (or anything that is not odi-oss) the slot says so beside the
action -- "Partition 1 holds the stock firmware. Writing replaces it, and you
lose it as a fallback." -- and the write asks a second time, naming what gets
overwritten: the kernel name, its build date and what U-Boot records.

Try is offered only for the slot the stick is not running, and only when that
slot is not already the committed one; the running, uncommitted slot offers
*Commit to partition N*, the same code path as the trial band's *Commit to this
image*. "What committing means", under the partitions, says which partition
U-Boot boots by default, that a trial is one-shot, and that a committed image
which later fails keeps booting itself. The page calls the
answering confd an override by the path it was started from (`exe`, argv[0]:
`/etc/config/confd/` for a `scripts/deploy.sh` install, `/bin/confd` for the
image copy), never by comparing build ids: a local image build stamps
`confd=local`, which matches no id.

The version shown for the **running** partition is the image it runs, from
`/etc/odi-build` (`image=`) or `/etc/version`; the U-Boot record
`sw_version<p>` is shown beside it when they differ. odi-oss `fwu.sh` does not
write that record unless asked, so on a trial it still names whatever the slot
held before -- which is what the tab used to show as the running version.

`sw_active` is U-Boot's own record of what it last booted and is never written
here. Partitions other than 0 and 1 are refused — `sw_tryactive=2` is the
bootloader's "no trial pending" state, so accepting it would mean doing nothing
while reporting success.

**Uploading an image can also be a shell job**: under the upload, the page
spells out the commands with this stick's own address and the partition it is
*not* running, so they can be pasted rather than adapted. The upload itself is
"Uploading an image" below.

## Default or changed

Each setting is labelled against two references, and neither is guessed.

**`/etc/config_default.xml`** and its HS twin are what the *image* ships, and
they are authoritative — but they cover only ten keys. A value matching one is
tagged `image default`; a value differing from one is tagged `changed` and the
shipped value is shown beside it.

There is deliberately no attempt to invent defaults for the other 174. The full
set lives inside the MIB and **there is no read-only way to read it out**:
`xmlconfig -def_mib -os` looks exactly like the command for the job and prints
the *current* configuration instead. Trusting it would have labelled every key
on the device a default — worse than having no label at all.

So the second reference is a **baseline captured from a stick you consider
correct**, which answers the question that actually gets asked: what have we
changed since. It lives on the device, not in this repo, because two sticks on
different lines legitimately differ in serial, VLAN and address and one shared
file would show the second as drifted in dozens of places.

```sh
SSH_OPTS='-S /tmp/odi_ctl' scripts/capture-baseline.sh admin@<stick>
```

Re-capture after deliberately changing something you mean to keep, or the UI
will keep flagging it. The script refuses to install a baseline of 50 rows or
fewer, since a truncated one silently marks everything as changed.

Worth knowing what this turns up in practice: one stick can differ from the
image on a couple of keys (`OMCI_CUSTOM_BDP` and `OMCI_CUSTOM_ME` are common
ones) while another matches every one of the ten — because the image's
defaults were rebuilt from one working configuration, not derived
independently.

## Guided fields

`schema/meta.tsv` carries hand-written help for the keys worth explaining:
a readable label, what the key actually does, the values it accepts, a valid
range, and — the useful part — which *other* keys have to be set before it does
anything.

That last one exists because the firmware silently ignores settings. `runomci.sh`
only passes `VLAN_MANU_TAG_VID` to `omci_app` when `VLAN_CFG_TYPE=1` **and**
`VLAN_MANU_MODE=1`; otherwise it sends `-iot_vid 65535` and your VLAN ID goes
nowhere. Worse, if the VID or the priority is empty it drops the whole `-iot_`
block. The UI shows such a key without a control or a value (whatever it
holds does nothing; the stored value is under Details), and says why in place:

    Not editable now: the firmware ignores this key unless VLAN_CFG_TYPE=1 and VLAN_MANU_MODE=1. Change that first.

On Config > VLAN the choice above the numbers takes the place of that text (next
section); an image that does not say what it reads still shows it.

The condition is judged on the values a Save would leave, so choosing mode 1
unlocks the VLAN ID at once, and setting it back drops an edit already typed
there. Save refuses any such edit left over. The daemon still accepts these
keys, because a backup restore writes them whatever the mode.

Values render as their meaning (`0 — SFU / bridge`, not `0`), and anything
outside its documented range is flagged.

Every claim in that file is sourced from the device — `/etc/runomci.sh` for how
a key reaches `omci_app`, and measurement for the rest. It is a **separate file
from `schema/keys.tsv` on purpose**: that one is regenerated from a stick and
would overwrite anything written by hand.

## Uploading an image

The Firmware tab used to hand out an `scp` command, on the grounds that a 3 MB
image could not be held in the memory this device has. That was true of holding
it; it was never true of moving it. The body is streamed straight to
`/tmp/img.upload.tar` in 64 KB pieces and is never in memory whole. That
name is confd's own; the ssh instructions use `/tmp/img.tar`, which an upload
removes, so a copy over ssh never changes the bytes a Write hashes.

**Raw bytes, not multipart.** `fetch(url, {body: file})` sends the file as the
body with no boundary to find, so there is no parser here to get wrong.

`read_request` gained two out-parameters for this — how much body arrived and
how much was declared — and it now returns **as soon as the body is known not
to fit**, rather than filling its buffer first. That is what makes the size
guard a real pre-body check: a request declaring 20 MB is refused on its
`Content-Length`, before a file is opened. Without that early return the read
loop went on waiting for a body that was never coming, blocked for the full
socket timeout, and the guard was never reached at all.

Every other route treats `body_have < body_want` as `413` — the same answer
`read_request` used to give itself, now given one layer up and sooner.

The upload is placed **after** authentication and the cross-site check, so
nothing unauthenticated can make this device write megabytes into the ramfs
every other process shares. A short write means that filesystem filled up, and
the partial file is removed rather than left there making it worse.

Writing is a **separate** action, and only offered for the partition the stick
is not running — the daemon refuses the running one by reading `sw_active`,
because `fwu.sh` would too but finding that out after the erase has begun is not
where anyone should learn it. On a stock-based image it blocks for about
eighty seconds and this server is serial, so nothing else is answered
meanwhile. On odi-oss the starter returns at once and the flash runs detached,
so the page polls `/api/firmware` for the state instead, and hides the write
button while one is running.

Integrity is not reimplemented here. `fwu_starter.sh` checks `fwu.sh` against
the md5 inside the tar, and `fwu.sh` checks the kernel and rootfs md5s before it
erases anything. The SHA-256 this route reports is about the **transfer**, to
compare with the one the release page and `SHA256SUMS` give for the image. confd
computes it itself, as the busybox of the stock-based image has no `sha256sum`.

## Tools

**The kernel log.** The switch and OMCI complaints live in the kernel ring
buffer until they scroll away &mdash; `create ani vlan for mbcast fail` and
`RT_ERR_RG_VLAN_USED_BY_SYSTEM`, the symptoms of an `OMCI_OLT_MODE` nobody
should be using, arrive there. The odi-oss boot scripts write to it too, and
the image forwards syslog to `SYSLOG_SERVER` when one is set, which is the way
to keep daemon logs.

Read with `klogctl(SYSLOG_ACTION_READ_ALL)`, not `cat /proc/kmsg`. Reading that
file **consumes** the buffer and then blocks waiting for more, so a page refresh
would eat the history and hang a server that handles one request at a time.
The priority prefix is never shown: the kernel writes a bare level (`<4>`), a
userland line written to `/dev/kmsg` carries its facility too (`<12>` is
user.warning), so the level is the low three bits and is rendered as a word in
its own column. A continuation line with no prefix of its own inherits the
level above it &mdash; which is how the `RT_ERR_` lines arrive. The heartbeats,
`odi_wdt: alive` every ten minutes and, while the `breadcrumbs.on` development
aid is on, `rcS: alive` every 30 s, are hidden by default, counted, and one tick away.

**Ping** is IPv4 literals only, and that is not fussiness. This server is
serial, so a hostname means a DNS lookup on a device that in bridge mode has no
route to a resolver: it would hang rather than fail, taking the whole UI with
it. In bridge mode it reaches the management LAN and not much else, so what it
actually answers is whether the management path works in both directions.

## Learned addresses

Both firmwares answer it. The stock diag prints three stanzas per entry;
odi-oss diag (`l2-table get all` in its own spelling) prints one header and a
line per row, with two more columns, `Type` (`uc` learned, `mc` a multicast
group) and `Ports` (a group member mask). The page reads either by zipping
each row against the header above it, and lists a group with its members
instead of a source port.

The Forwarding counters say whether frames cross. This says *who* is crossing,
and on which side each address was learned — port 2 faces the fibre, port 0 the
SFP host — so an address that only ever appears on the host side never reached
the line.

Its own route rather than another line in the status scrape, and the reason is
size: `status` is 16 KB and the counter dump alone is 5.9 KB, so a few hundred
learned addresses would push the optics and the ONU state out of the response —
breaking the page that is always on screen to improve one that is not.

Parsed by zipping each MAC-shaped line against the header above it rather than
by column position. `diag` has four different header layouts for this table
depending on which lookup variant is asked for, and a positional parse would
mis-label the columns for any of them without saying so.

## Status / roadmap

| phase | scope | |
|---|---|---|
| 1 | schema, values, status | **done** |
| 2 | writes, verified, with apply | **done** |
| 3 | `apply` classes derived from the firmware | **done** |
| 4 | `SW_PORT_TBL` row add/remove | **not doing** — see below |
| 5 | firmware: partitions, trial boot, keep, reboot | **done** |
| 6 | image upload from the browser | **done** |

### Why there is no row add/remove

Phase 4 was going to let the Advanced tab add and delete `SW_PORT_TBL` rows.
It is not a UI feature waiting to be written: **the device has no safe
mechanism for it.**

What the firmware actually offers, read out of the shipped binaries:

- `/etc/scripts/flash` accepts exactly four commands — `all`, `default`,
  `get`, `set`. There is no add and no delete.
- `xmlconfig`'s own usage lists `-g`, `-s`, `-h`, `-if`, `-def`, `-nodef`,
  `-of` and `-def_mib`. Also no add and no delete. (A `-index` string exists
  in the binary but appears in no usage text.)
- Rows *are* created — `xmlconfig` calls `mib_chain_add`, and fails with
  `[ERR] mib_chain_add failed for dir(%s, %d)` — but only while **importing a
  whole configuration file** with `-if`. That is a total rewrite of the
  configuration, not a surgical row insert, and it is what `flash default`
  uses.
- `libmib.so.0` does export `__mib_chain_add` and `__mib_chain_delete`, and
  `/bin/mib` imports them, but `/bin/mib` has no usage text and no
  command-line surface for them. Reaching them means linking `libmib` and
  `librtk` into this daemon — the opposite of the rule the exporter already
  settled on for the same reason: fork the vendor CLI, do not link the vendor
  libraries, because the behaviour that matters lives in the tool rather than
  in the library call.

So the only available path is "export the whole config, edit the XML, import
it back", which trades a per-key write with a read-back for a whole-file
replacement with none. Against that, `xmlconfig` carries
`[ERR] Warning, unknown dir.idx.entry`, so a `-s` to an index that does not
exist is at best a warning — and a malformed table address is already known to
exit 0 having written **a different entry** (see "Keeping the schema honest" in
`BUILDING.md`).

Editing the fields of an existing row works today and is what the actual lead
needed anyway: the upstream report matching this symptom is fixed by
setting `PVID` on the row that is already there, not by adding one.

If this is ever genuinely needed, the honest order is: establish on a stick you
can afford to lose whether `-s TBL.<new index>.<field>` creates, warns, or
silently writes elsewhere; then decide. Nothing here should be built on a guess
about that.

### Backup, and the reset that does not end sticks

Every thread about resetting this device says `flash_eraseall /dev/mtd3`. That
erases the whole config partition: both MIB stores, the identity in the `hs`
store, this daemon's credential file, and any override binary living beside it.
Anime4000/RTL960x#84 has people doing it, including one who ran it across mtd3,
mtd4 and mtd5 and lost the device outright.

**The vendor ships a supported reset that is per-store**, and the split is
exactly the one that matters:

| store | keys | holds |
|---|---|---|
| `cs` | 118 | service config — VLAN, management IP, `DEVICE_TYPE`, the `OMCI_*` settings |
| `hs` | 62 | the hardware identity — `GPON_SN`, `MAC_KEY`, `ELAN_MAC_ADDR`, `PON_VENDOR_ID` |

So `flash default cs` gives back a clean service configuration and leaves the
values that cannot be regenerated alone. It rewrites `/var/config/lastgood.xml`
rather than erasing the partition, so files there — `confd.auth`, an overridden
`confd` or `metricsd` — survive it too. On the stock firmware it is the vendor
reset of the whole service store, `GPON_PLOAM_PASSWD` included, which is in `cs`
and which some lines authenticate on. On odi-oss it merges the nine keys of
`/etc/config_default.xml` (see above) and leaves every other key, the PLOAM
password and the management address included, as it was; the page lists what
it resets and what it keeps, as odi-oss does it.

**`hs` is not reachable from here.** The route hardcodes the store, and a
`store=` parameter cannot steer it — there is a check for that. The reset people
want is the service one; the one that ends sticks is the other.

### The backup is a precondition, not a suggestion

The page fetches the backup as a blob, hands it to the browser, and **only then**
makes the destructive call — the reset does not run if the fetch fails or comes
back empty. A link the operator is told to click first is not a precondition, it
is a hope, and resets done without one are the whole reason there are dead
sticks in those threads.

It is served as a download rather than shown, because a page you have to
remember to copy out of is not a backup, and it carries the identity keys in
clear — which is the point of it, and why it needs the same credential as
everything else.

### The whole flash

`GET /api/flash-backup` is the last resort copy: the eight partitions in flash
order, byte for byte what `dd` over ssh reads (odi-oss docs/FLASHING.md). It is
not a settings backup and there is no restore from the page. It is the one
answer a child sends: it lasts as long as the client takes, and a serial server
would either hold every other request for that long or cut off a slow link. The
child runs at nice 19, one at a time, with `alarm()` as its bound. The page
reads the whole answer before it saves anything, so a refusal or a cut download
never leaves a file that looks like a backup.

### Encrypted backups

The backup holds the serial number, the line login and every credential in the
store, so the page encrypts it with a password before it is saved. Plain XML is
still one explicit click away (*Download without encryption*), because the
`flash set` recovery steps and a stick that cannot run this page need it.

All of it runs in the browser, in `web/crypto.js`, and the daemon is unchanged:
`/api/backup` still answers plain XML. The page is served over plain HTTP on a
private address, where browsers hide `crypto.subtle`, so the module carries its
own SHA-256, HMAC, PBKDF2 and AES-256-CBC (about 11 KB), checked against the
FIPS, RFC and NIST vectors and against the `openssl` command line in both
directions by `make check`. Only `crypto.getRandomValues` (the salt) is used from
the browser.

The file is what `openssl enc -aes-256-cbc -pbkdf2 -md sha256` writes, so it
opens without this project (command in API.md). OpenSSL stores no iteration
count, so 200000 is part of the format; it costs about 0.5 s in node and a few
seconds on a slow phone, and it is the only brake on guessing a password from a
stolen file.

CBC does not authenticate. A wrong password gives bad padding 255 times in 256,
and garbage that has valid padding the other time, so restore decrypts, then
requires the text to parse as a backup (at least one `<Value>`) before it diffs
anything. A file that fails is reported as *wrong password, or damaged* and
nothing is written. The reset's backup takes the same optional password.

### Restoring a backup

**No daemon route for settings, deliberately.** The browser reads the file, parses it, and
replays it through `/api/config` — the same path the Config tab writes through,
which validates every value against the schema, refuses the SerDes keys, demands
`_confirm=identity` for the nine the line authenticates on, and reads every
write back.

A dedicated restore endpoint taking a whole XML file would be a way around all
of it, and the one key it would let through unchecked is `LAN_SDS_MODE` — the
key that takes ssh, telnet and this page with it at once.

It also makes a restore reviewable: the file is diffed against what the device
holds and nothing is written until the differences are on screen. Keys that
already match are not rewritten, because a restore reporting 184 writes tells
you nothing about what actually changed. They may still wait for an apply that
failed or was never run, which the page cannot see: when the file holds OMCI keys
that are stored already and writing the others would offer no apply, *Apply what
is stored* sends `omci-live`, and omcid says what waits. A VLAN change among it is applied at
once, so the page says beside the button what the stored VLAN does. Identity keys are listed in the same
table, each with its own tick box, unticked, and left alone unless ticked — a
backup restored onto a *different* stick would otherwise overwrite the serial
number and MAC key that line authenticates on, and copying one stick's serial to
another while keeping the other's MAC key is a choice the page lets you make key
by key. The confirmation names exactly the ticked ones, and `_confirm=identity`
goes only with a request that carries a ticked key.

A backup leaves out the odi-only keys that were unset, and those of a newer firmware, so a
restore leaves them alone, with one exception: a file that has `VLAN_CFG_TYPE` and
`VLAN_MANU_MODE` holds the whole VLAN choice, and takes `VLAN_MANU_OUTER_VID` and
`SVLAN_TPID_8100` off when it does not list them. `SVLAN_TPID_8100` stays, with a note, when the
OLT sets the rules both before and after: some lines need it on its own.

The ONU identity switch (`omci-identity.on`) is a file, not a key, so the backup
records it as its own comment line, `<!-- odi-switch omci-identity.on=on -->`.
A comment, because `parseBackup` and anything reading the `flash` output only
know `<Value/>` elements and skip it: an older page still parses a new file, and
a new page reads a file without the line as "leave the switch alone". It counts as
an identity item (it changes what the OLT is told), shown in the table when it
differs from the stick and set through `/api/switch`, not `/api/config`, when
ticked.

### The files beside the stores

The two stores are not all of the partition that cannot be made again: the SSH
host key, the sign-in keys, the first captured identity and, on some boards, the
laser calibration the stock firmware left there. `/api/backup` puts them before
the stores, one comment each (API.md), and not as a second format such as a tar:
the backup stays one text file that an older page restores as before, the daemon
needs no archive writer and the browser no archive reader, and `awk` and `base64`
take a file out. Each block has its size and SHA-256 and the file has an end line
with the count, because CBC does not notice a cut or changed file.

Writing back is the one restore route (`/api/restore-file`), one file a request.
It does not take a path: a fixed table holds each name it writes, its mode, its
size limit and a check of its content. A file the table does not have stays in
the backup. The web password is left out of it (setting one on the page does the
same, without the chance of a lock-out), as are the start-up switches and
`lan-ip`, which can cut the stick off. Every write goes to a temporary name,
is read back and renamed, with 32 KB of the partition left free.

The page compares the files of the chosen backup with those of a backup it takes
from the stick, and saves a backup of the stick before the first write, which is
the way back. It ticks only files the stick lacks, and only when the serial
number and MAC address of the backup are the ones the stick holds: calibration,
keys and identity of another unit do not belong on this one. Calibration is
always asked for in a dialog of its own, and a no there leaves out the
calibration alone. A stick whose settings were erased has
no serial number to compare, and its recreated store has a MAC address of its own,
so nothing is ticked there; the owner ticks. The two values are settings that
can be copied to another unit, so a match is not proof of the same hardware and
the calibration question does not claim it.

### Writing

A write carrying an `Origin` that does not match `Host` is refused with `403`;
see "Cross-site writes are refused" below.

Every write is **read back and compared**, because `flash set` reports success
for things it did not do. A batch is per-key: a refused or invalid key does not
stop the others, and each gets its own verdict.

Nothing is applied implicitly. The response says which apply class the changes
need and the caller decides, because a config write on this device does nothing
until the reader re-reads it: `omci_app` or omcid restarts, `network.sh`
re-applies the addresses, or the stick reboots. On odi-oss it also lists the
actions (`needs`) and whether any key is stock-only (`stock`).

Refused regardless of what the schema says: `LAN_SDS_MODE`, `LAN_SPEED_MODE`,
`FIBER_MODE`. Identity keys need `_confirm=identity` in the same body. Values
are validated server-side against their type, not only in the browser, since a
request need not come from the page.

Clearing a key is rejected with a message saying why, except two groups. The
odi-only keys of types `hostport`, `ascii14`, `ascii4`, `fixedme`, `routes`,
`ipv4list3`, `vlanid`, `mcastvid` and `cidr4host` (`SYSLOG_SERVER`, `NTP_SERVER`,
`ONU_HW_VERSION`, `ONU_VENDOR_ID`, `OMCI_FIXED_ME`, `LAN_ROUTES`, `DNS_SERVERS`,
`MGMT_VLAN`, `OMCI_MCAST_VID`, `VLAN_MANU_OUTER_VID`, `MGMT_VLAN_ADDR`), and `ODI_DEVICE_NAME` (a `str32`) and `OMCI_POTS_SLOT_ID`
(an `int`), both listed by name beside the LOID keys in `empty_ok_key`, which odi-oss `flash` keeps in its own file and
removes on an empty value; and the stock keys whose empty value is their default or off
state: `RTK_DEVINFO_SPECVER`, `LOID`, `LOID_PASSWD`, `LOID_OLD`,
`LOID_PASSWD_OLD`, `GPON_PLOAM_PASSWD` and `POSIX_TZ_STRING` (empty is UTC). odi-oss `flash` stores an empty
value for a stock key. The stock `flash set` guards its set branch with
`[ "$3" != "" ]`, so there an empty value falls through to its usage text and
exits 1, and the write is reported as failed.

## Authentication

One credential, in `/etc/config/confd.auth`. A browser signs in with it once,
on the sign-in page, and gets a session cookie; `curl` and scripts send it as
HTTP Basic on every request (see "Sessions" below). The file can be written by
hand as `user:password`:

```sh
ssh admin@<stick> 'printf "user:password" > /etc/config/confd.auth; chmod 600 /etc/config/confd.auth'
```

confd replaces that line with a hash of the password at the first sign-in that
proves it (see "The file holds a hash" below).

**With no credential file, confd answers to a built-in `admin` / `admin`** —
the same credential `SUSER_NAME`/`SUSER_PASSWORD` ship with, and the ssh and
telnet login on the stock firmware. (odi-oss has no telnet, and logs in as root
with SSH keys or a per-build password; the fallback is unchanged there.)

This used to be a refusal, which is the safer posture in the abstract and the
wrong one here. `/etc/config` is precisely the partition a factory reset
erases, so "no credential file" is the state of every freshly reset stick and
of every stick flashed with an image that never had one written. Refusing left
a config UI nobody could open, on a device whose remaining management paths are
telnet and a 2007 dropbear that no current ssh client will talk to.

The fallback is to a **weaker** credential, never to none. Every request is
still checked, the comparison is still constant-time, a wrong password is still
`401`, and a failure still costs a second. An empty file counts as absent for
the same reason: truncating the file is how anyone clears a password, and
treating the result as "accept nothing" would lock you out of the device you
were changing the password on.

### The file holds a hash

Up to v1.19.0 the file was the password, as typed. Everything that reads
`/etc/config` could read it: a copy of the partition, the support bundle before
its scrub, any process on the stick. And a password is rarely used in one place
only. The file now holds one line:

```
user:$pbkdf2-sha256$<iterations>$<salt>$<hash>
```

`<iterations>` is a decimal count, `<salt>` 16 random bytes and `<hash>` 32
bytes, both in lowercase hex (capitals are read too). The hash is
PBKDF2-HMAC-SHA256 of the password with that salt and count, and the username
stays readable: it is not the secret. The same value comes out of
`openssl kdf -keylen 32 -kdfopt digest:SHA256 -kdfopt pass:<password>
-kdfopt hexsalt:<salt> -kdfopt iter:<iterations> PBKDF2`. The fields are those
of passlib's `pbkdf2_sha256`, but passlib writes them in its own base64, so a
line from there does not work here.

- **Why PBKDF2.** It is SHA-256 in a loop: about 3 KB of code (`src/sha256.c`, with
  HMAC and PBKDF2, is 2.8 KB of text at `-Os`) and a few hundred bytes of stack. scrypt and argon2 are the better choice
  where there is memory to spend, since they cost an attacker memory as well as
  time; they want megabytes, and the stick has under two free.
- **The count** is `PBKDF2_ITER` in `src/confd.h`, 16000, aimed at 0.3 to 0.5 s
  for one check on the stick. Measured on an RTL9602C (RLX5281, idle): 381 to
  397 ms for 16000 rounds over nine runs, about 0.4 s. It is far below what a
  server would use, because this CPU is: the hash turns a leaked file from "the
  password" into work per guess, which protects a good password and only slows
  down the finding of a poor one. The count is stored in the line, so it can be
  raised later and older files keep working. A line may ask for 160000 at
  most, about 4 s.
- **A file as typed keeps working, for good.** It is what every stick updated
  from an earlier release has, and what the `printf` above writes. The first
  sign-in that proves the password (the form, Basic, or the password asked
  again for the VoIP secrets) replaces the file with the hashed line: one
  write, by rename, mode 0600. A wrong password changes nothing. A stick that
  cannot write the file keeps the one it has. A safe-mode boot never does this,
  since what signs in there is not what the file holds. A save from the page
  always stores the hash. The new file is written and synced under its
  temporary name, then the old one is read once more and must still hold the
  line that was proven, and only then comes the rename: the hash took 0.4 s to
  make and the write to flash takes time too, and a file rewritten over ssh
  meanwhile must not get the hash of the password it has just replaced renamed
  over it. What is left is the moment between that read and the rename. A
  hashed line longer than the 254 bytes that are read back is not written
  either: that takes a username of 136 characters or more typed into the file
  (the page allows 64), and such a file stays as typed.
- **Not during a firmware trial.** A sign-in makes the hash only when
  `/var/run/odi-slot` says the running image is committed: read whole, with
  one `uncommitted=` line, which is `uncommitted=0`. Otherwise it leaves a
  file as typed alone, and makes the hash at the first sign-in after the
  commit. The other slot may hold a confd from before the hash, and a trial
  that is not kept boots it: see the next point. No such file is not "committed"
  on an image that has `slot-state.sh`: the trial is in the U-Boot environment
  whether or not the script has run yet, and confd does not run it from a
  sign-in to find out (it may take twelve seconds). An image with neither the
  file nor the script (a stock-based one) has no trial to wait for. A password **saved from the page** during a
  trial is stored as a hash all the same, because the operator asked for a
  write; if the trial is then dropped for an older image, the next point
  applies.
- **Going back to a confd from before the hash** (v1.19.0 or older: a trial
  not kept after a save, or an older image flashed later). That confd compares
  the file with what is typed, so the password no longer signs in, and the
  text after the colon in the file would. The way back is the safe mode (sign
  in as `admin` / `admin` and save a password, which that confd writes as
  typed), or over ssh
  `printf "user:password" > /etc/config/confd.auth`.
- **A damaged hashed line lets nobody in.** A line that starts with
  `$pbkdf2-sha256$` and is not a whole one (a field short, a count of 0 or above
  the limit) is treated like a file that cannot be read: every sign-in is
  refused, the default included, and the safe mode is the way back. Read as a
  password as typed, the text in the file would be the password, known to
  whoever has seen the file. A count above the limit is refused rather than
  run, so a typo cannot make the one thread spend minutes per sign-in. So is a
  line of 255 bytes or more, which does not fit the buffer it is read into: it
  used to be cut there without a word, and its first 255 bytes were the
  credential. The same limit, 254 bytes, holds for what confd writes.
- **A password as typed cannot begin with `$pbkdf2-sha256$`**; one set from
  the page can, since it is stored hashed. This is a known edge of the update:
  the page of v1.19.0 and older would store a password beginning with exactly
  those fifteen characters as typed, and such a file now reads as a damaged
  hash and lets nobody in. The safe mode is the way back there too. Any other
  mark inside a one-line text file would collide with some password in the
  same way; this one is long and unlikely.
- **No control characters against a hash.** HMAC pads a short key with zero
  bytes, so PBKDF2 gives the same result for a password and for that password
  followed by a NUL, which a Basic header can carry. A credential with a
  control character in it (below 0x20, or 0x7f) is therefore refused before it
  is hashed or remembered; no password saved from the page ever had one. A
  file as typed is compared byte for byte, so one with such a character keeps
  working and is simply never turned into a hash.
- **Basic does not pay for it on every request.** A script sends the password
  with each request, and 0.4 s of hashing each time, on a server with one
  thread, would be felt by everything else. After the first check that
  succeeds, confd keeps a tag of the credential that was presented:
  HMAC-SHA256 under a key read from `/dev/urandom`, in RAM only. Later requests
  are compared with the tag. It is dropped when the line in the file is not
  the one it was made for (told by a tag of the line under the same key, not
  by a copy of the line, which for a file as typed would be the password),
  and with the process. That tag is a fast hash of the password, which is the
  thing the file no longer is; it is never on flash, and whoever can read
  confd's memory can read the password itself in the request buffer, since the
  UI is plain HTTP. So the slow hash runs for the first right password after a
  start of confd or a change of the file, and not again for that line. The
  sign-in page and sign-out, which need no credential, never run it: they look
  for a session cookie only.
- **Wrong guesses before the first right one are spaced out.** Until a
  password has been proven there is no tag, and telling a wrong password from
  the right one takes the slow hash each time. The second a failure costs is a
  sleep; the hash is the one CPU at full load, taken from omcid, for anyone
  who can reach the port. So after a wrong password that cost a hash, the next
  check that would cost one first sleeps out a pause: four times what the hash
  took, 1.6 s with the measured 0.4 s (one second at least, five at most).
  Guessing then gets a fifth of the CPU. The check is held back, not refused:
  refusing would turn away the right password with the wrong ones, and one
  client that keeps guessing could keep everyone else from ever signing in.
  Sleeping is what a failure has always cost in this one-threaded daemon; a
  valid sign-in waits its turn behind the guesses, as before, and succeeds
  when it is served. A stick with no `/dev/urandom` has no key for the tag and
  runs the hash for every Basic request.
- **"Same password saved again"** is now "the stored hash is of this
  password", since a new salt makes every hash different. It costs one check
  and still writes nothing.

What this does not do: the password still crosses the LAN in clear at sign-in
and with every Basic request, and the session cookie does too.

### Changing it, from the page

System > Access has the field, and it **creates `/etc/config/confd.auth` if it
is not there** — which is the whole point, because the state it fixes is the
state of every factory-reset stick. Telling an operator to go and find an ssh
client that still speaks to a 2007 dropbear is how the default stays in place
forever.

What authorises it is the credential already in force: `serve()` has checked it
before the route runs and a cross-origin POST is already refused, so there is no
second password prompt. That is the same standard as every other write here,
including the ones that change what the OLT authenticates against.

A credential that cannot be expressed in the file format is **refused, not
rewritten** — no colon in the username, no newline in either half, 4 to 128
characters. A mangled credential is one nobody can log in with, on a device
where finding that out means a site visit. (The password is stored hashed and
could be anything; the rules are kept so that a password the page takes is
also one that can be written into the file by hand.) The file is written
`0600`, with an explicit `chmod`: `open()`'s mode applies only when the file is created, so
rewriting one that already exists world-readable would leave it that way.

Afterwards the browser that made the change stays signed in, and every other
session ends: a browser that signed in with the old password has to sign in
with the new one. The page says so.

### Saying so is what makes it defensible

`/api/firmware` reports `defaultauth`, and while it is true the page shows
the password block of System &rsaquo; Access and nothing else: no tab, no
setup wizard, no save bar. Saving a password opens the rest.

"Default" means that no credential was set: there is no `confd.auth`, or it
is empty, or the boot is a safe-mode boot that opens the default
(`login=default` in `/var/run/safe-mode`, or no `login=` line), which does not
read it. It does not
mean a particular password. A file somebody wrote counts as theirs, even one
that says `admin:admin`, as typed or as a hash: saving `admin` / `admin` from the form writes the file
(the skip of a credential saved again compares with the file, and there is
none) and opens the page. One check, `auth_state()` in `http.c`, answers
`defaultauth` and every route that refuses the default (adding an SSH key, the
backup, the VoIP secrets and the VoIP status report), so the page and the
server cannot disagree. A file that is there and cannot be read is neither:
nobody signs in, and those routes answer `503`, since a browser signed in
before still has its session and must not pass for the owner.

A safe-mode boot that opens the default keeps it in force until the reboot,
whatever is saved. There `authsaved` turns true at the first save and the page
opens, so firmware upload stays reachable in the recovery boot; adding a key
and the backup (and so *Back up, then reset*) stay refused for the whole boot,
and the page says so beside each. A safe-mode boot that keeps the saved
credential (`login=stored`) is like any boot here: a saved password applies
at once, and keys and the backup are open to it.

Earlier releases compared the content of the file with the default, so
`admin:admin` in the file kept the warning while the routes let it through.
With a hash in the file that comparison would mean trying the default against
the hash.

### Every request is checked, which the stock UI cannot say

The credential is verified on **every** request, in constant time, before the
request is parsed at all. That is worth stating plainly because the vendor's
`boa` does not do it. From Anime4000/RTL960x#84, a factory reset driven by two
`curl` calls:

```
curl -X POST .../boaform/admin/formLogin --data-raw '...username=admin&password=admin...'
curl -X POST .../boaform/formSaveConfig  --data-raw 'reset=Reset&submit-url=%2Fsaveconf.asp'
```

> How you can see - no tokens/etc are required to make a second request (WTF?
> Security???) It's likely web server just whitelists your IP and accepts all
> further admin request without authentication.

Whatever `boa` is actually keying on, the erase went through without the second
request carrying anything. The same shape here answers `401`.

Two related properties fall out of the same design. Signing in does **not
take a lock**: several browsers can be signed in at once, and a second tool
polling the device with Basic does not evict your session &mdash; unlike the
stock UI, which allows one login at a time, and unlike ssh on this stick, which allows one
connection and made the upstream Prometheus collectors fight the operator for
it. And a failed attempt **sleeps one second before answering**: the server is
single-threaded and serial, so that is a hard global rate limit rather than a
per-connection one. Measured without it, this device answers 319 guesses a
second.

### Sessions

Up to v1.10.0 this was HTTP Basic alone, deliberately stateless: no cookie, no
token, no expiry. Two things made that the wrong trade for a browser.

- **Sign out could not be done.** The browser holds a Basic credential and
  replays it; the server can only answer `401` and hope the browser forgets.
  Chromium answers that `401` by opening its own password dialog over the page,
  which reads as a broken sign-out, and the sign-out form itself was refused as
  cross-site: under `Referrer-Policy: no-referrer` a Chromium form post carries
  `Origin: null` (odi-oss#239).
- **The password crossed the network with every request.** The UI is plain
  HTTP and polls every 15 seconds. A session token crosses it too, but it is
  not the password, it is useless to anyone once it ends, and it ends.

So a browser now signs in on `/login` and gets a session:

- **The token** is 16 bytes from `/dev/urandom`, as 32 hex digits, in a cookie
  `odi_session` marked `HttpOnly` (the page's scripts cannot read it) and
  `SameSite=Strict` (the browser does not send it on a request another site
  starts, which backs up the `Origin` check below). No `Secure`: there is no
  HTTPS to require. No `Max-Age`: the browser drops it when it closes.
- **The table** is 8 rows in RAM. A ninth sign-in drops the least recently used
  row. Nothing is written to flash, so a confd restart signs everyone out, and
  a token cannot be read off the config partition.
- **A session ends** after 30 minutes without a request, after 24 hours in all,
  at sign-out, when confd restarts, or when the password changes (every session
  but the one that changed it). An open page polls every 15 seconds, so in
  practice only the 24 hours ends a session that is in use. When one ends, the
  page's next request gets `401` and the page goes to `/login`, keeping the view
  in the location hash.
- **Sign out deletes the row**, so it ends the session for certain, and clears
  the cookie. It needs no credential and takes any `Origin`: the worst a
  foreign page can do with it is sign you out.
- **Sign-in costs a second when it fails**, the same global rate limit as a
  wrong Basic header. The comparison is constant-time, like Basic's. Token
  lookups compare every live row in full.

**Basic stays, for everything that is not a browser.** A request with a
correct Basic header is served exactly as before, so `curl -u` and every
script keep working. What changed is the challenge: `WWW-Authenticate` is sent
only in answer to a Basic header that was wrong. A request with no credential
gets `303` to `/login` when it is a browser opening a page (a `GET` that accepts
`text/html`) and a bare `401` otherwise. Sending the challenge to the page's
own requests is what makes a browser open its password dialog; the cost is
that a client which waits to be challenged before it sends Basic (`wget`
without `--auth-no-challenge`) has to send it up front.

One case is not covered: a browser that typed the password into the old Basic
dialog keeps that credential until it closes, and keeps sending it. Sign out
still ends its session, but the cached Basic header signs it straight back in,
until the browser is closed. That lasts only until the first restart of the
browser after the update, since nothing asks for Basic any more.

Failed attempts are **delayed one second**. Without that, the only limit on
guessing was how fast the device could answer — measured at **319
attempts/sec**, enough to walk a human-chosen password. The daemon is
single-threaded and serial, so the delay is a hard global rate limit rather
than a per-connection one: an attacker cannot open more sockets to go faster.
Measured after: **1/sec**, with correct logins unaffected. A request that offers
no credential at all guessed nothing and is answered at once.

**`Sec-Fetch-Site` does little over plain HTTP.** `request_refusal()` refuses a
request a browser marks `cross-site`, but browsers send the `Sec-Fetch-*`
headers only to HTTPS and `localhost`: Chromium sends none of them to
`http://192.168.1.1` (checked in Chrome, 2026-10). The writes do not depend on it (the
`Origin` check and now `SameSite=Strict` cover them); a cross-site `GET` such as
the diagnostics bundle is held back only by the credential.

### Cross-site writes are refused

Basic has no token, and the browser replays the credential on any request to
this host — including one a page on another site caused. Without a check, any
page the operator visits could POST `action=reboot` to `/api/firmware`, or
rewrite `GPON_SN` with `_confirm=identity`. A urlencoded form POST is a
CORS-simple request, so nothing preflights it, and the attacker being unable to
*read* the reply does not help: every one of those routes is a write.

So a write carrying an `Origin` header that does not match `Host` is refused
with `403`. A write carrying no `Origin` is allowed — that is `curl` and this
repo's own scripts, and an attacker who can set arbitrary headers is not doing
CSRF in the first place. Every current browser sends `Origin` on a cross-origin
POST, form submissions included.

The credential travels in cleartext, because this server does not speak TLS.
That is a decision, not something the hardware rules out. Our own estimate was
that a handshake on a ~300 BogoMIPS core is not worth its cost, and that
estimate was never measured here. Another open implementation for this same
board has measured it: an embedded TLS 1.3 stack (Mongoose) completes a
handshake in about 0.1 s on this core (92 ms from a host), adds about 22 KiB
compressed to the image, and serves a 158 KB script in 0.15 s. It also needed
three fixes in that library to run on a big-endian target (one cipher took the
little-endian path, a signature was not DER-encoded and 4 of 400 handshakes
were refused, and malformed key bytes), so adopting it here would be new code
in a freestanding, syscall-only daemon, with its own licence and test cost,
and a check first that the rootfs partition has the room. We have not done
that work and the decision stands: no TLS, cleartext on the host link.

What that exposes is the host link only, the one cable between the stick and
the machine that manages it; on the odi-oss image the fibre side answers
nothing but OMCI, so the UI is reachable from nowhere else. Someone on that link can read the
credential. Use a credential you do not reuse, treat the machine on the other
end of the cable as the real perimeter, and prefer ssh keys (System > Access)
for anything you do not need a browser for.

## Static routes of the management interface

`LAN_ROUTES` (odi-oss, odi-only, empty by default) lets the stick be reached from
another subnet without NAT. The editor is a table of Destination and Gateway
rows (`web/lanroutes.js`), serialised to `DEST via GW` entries joined by bare
commas (`routesSerialise` in `web/validate.js`) and read back tolerating extra
spaces. The page and `lan_routes_parse` (`src/mib.c`) hold one grammar, and the
rows of `scripts/fixtures/validation-vectors.tsv` run through both. The gateway
rule needs the management addresses, which are other keys: confd judges it from
the same request, then the store (`lan_routes_refusal`); the page judges it from
the pending edits, then the stored values, and also refuses an address or netmask
edit that would leave a stored gateway outside, because the firmware turns the
whole key off then. That second rule is the page's only: confd does not look at
the stored routes when an address is written. One rule is confd's only: a
destination that is the network the stick is on, which `network.sh` refuses
too, is refused by `lan_routes_refusal` and not checked by the page.

Routes are saved through the address trial (the key is in `NET_KEYS`, and
`/api/config` refuses it while the script exists). When the trial changes only the
routes there is no new address to prove, so the dialog stays on the current page
and offers Keep at once.

## The management VLAN

`MGMT_VLAN` and `MGMT_VLAN_ADDR` (odi-oss, odi-only, off by default) give the
router a way in on a VLAN of the host link, tagged, beside the untagged
management address, which is never touched. They sit on Config > Network after
the static routes, and are offered only when `/api/firmware` says `mgmt_vlan`
(the daemon checks for `/sys/module/odi_switch/parameters/mgmt_vlan`, which only
an image whose switch driver has the rules exports; `GATED` in `web/config.js`).
That answer is part of `/api/init`, so the page knows before it draws the form;
a stick on the stock firmware or an older odi-oss image never shows the fields.

A VLAN ID the OLT provisions for a service is refused too: the switch driver
reports the list (`odi_switch.service_vids`, which omcid writes after every
rebuild) and `/api/firmware` passes it on as `service_vids`, so the daemon
(`mgmt_vlan_refusal()`, `mgmt_vid_in_service()`) and the page (`mgmtVlanProblem()`,
`vidInList()`) judge the same list. It is only what omcid last said: empty before
the OLT has provisioned anything, in which case nothing is refused and the driver
keeps the rules out itself while a service holds the VID. The driver's answer
`mgmt_vlan_clash` is shown under the VLAN ID (`mgmtVlanSuspended()`). A list that
cannot be read refuses nothing.
The VID the driver already keeps out (`mgmt_vlan_clash`) is the saved setting, not
a new choice, and is not refused (`mgmt_vlan_clash_vid()`, `S.FW.mgmt_vlan_clash`),
as `network.sh` leaves it alone: the address of a suspended VLAN can be changed.

They are class live with the action `mgmt-vlan` (`apply.sh mgmt-vlan`), run once
for either key right after the save. It prints its plan and applies one second
later, so the answer leaves before a connection over the VLAN is cut; the page
shows that line. Neither key goes through the address trial: nothing here can
take the untagged way in down. Before saving, a page served on an address inside
the stored VLAN network (`onMgmtVlan()`, with `via` of `/api/netaddr`) asks for confirmation, since the change
drops that very connection. A stored VLAN that the stick has since turned off
(a management address moved onto its network, which nothing refuses) is said
under the VLAN address (`mgmtVlanWarning()`). A restore writes the two keys right
after the management addresses (`ORDER` in `web/restore.js`), in one request.

## Moving the management address

On an odi-oss image a change of the management address is a trial (odi-oss
`mgmt-addr.sh`: applied in RAM, the old address kept on an alias, reverted after
90 s unless a Keep arrives on a new address). The page moves the browser with it,
by itself, in three steps.

1. **`try` answers, the address moves a second later.** The page asks
   `/api/netaddr` for the state, which lists the addresses the trial added
   (`new_LAN_IP_ADDR`, and `new_LAN_IP_ADDR2` when the second address is on and
   new; the ones the stick already answered on are not new).
2. **The page on the old address looks for the new one.** Every two seconds,
   until one answers or the trial ends, it probes each new address with a
   `no-cors` `fetch` (`credentials: omit`, 2.5 s timeout). That works across
   origins without weakening anything: the response is opaque, so the page learns
   only that something speaks HTTP there. It needs no endpoint of its own: the
   stick refuses a cross-site fetch with `403` before it looks at any
   credential, which is also why the probe never costs the one-second delay of a
   failed sign-in on the single thread. The primary is tried before the second
   address; the first that answers is where the browser goes.
3. **The browser navigates to it** (`location.assign`), keeping the scheme and
   the port the page was loaded with, and the page there, loaded mid-trial,
   opens the same dialog with the remaining countdown and a working Keep (its
   `via` is a new address).

If nothing ever answers (no route from this computer, a wrong address, an
`https` page whose certificate does not name the new address) the page stays,
keeps the countdown and the Revert button, and says what it is waiting for and
what to do. A page on the new address that stops answering (the trial ended)
offers a link back to the address before.

**Once per trial per tab.** The redirect marks the trial in `sessionStorage`
(its `trial_id`), so a tab sent back by the Back button, after a cancelled
password prompt, shows the dialog and the link and does not bounce again.

**A netmask-only change** adds no address, so there is nothing to open and the
page stays; the script accepts a Keep only from a client on the new netmask, and
the dialog says so. **A changed second address** is a target like the primary
when it is new. **A safe-mode boot** stores the keys directly: there is no
trial and nothing to keep, and the page looks for the new address after the apply
and opens it the same way, for up to a minute.

### Why the password is asked again, and no token carries it over

The session cookie belongs to the address the browser signed in on (a cookie
is kept per host): the new address is a different place and has none, and the
page cannot read the cookie to carry it over, since it is `HttpOnly`.

A token that logs the new address in would have to travel in a URL, in a daemon
that speaks cleartext HTTP, where browsers keep it in history and send it as a
`Referer`, accepted by the one code path that is the sign-in. A token that is only allowed
to Keep or Revert is safe enough but buys nothing: the user then needs the
password anyway to use the UI on the new address, so the number of prompts is
the same (one). So the design is the second one the task allowed: the new
address signs in as any other address, with the countdown visible on the page
that opens. Nothing about the sign-in changed, so the sign-in that fails closed
(a credential file that cannot be read refuses everyone) is untouched, and the
password is never in a URL.

## SSH keys

System > Access, "SSH keys": the public keys that log in as `root` over ssh without
a password, one OpenSSH line each. The list is the file as it is, so a key
added by hand shows up too, and Remove names the line number the server
reported rather than re-sending the key.

The file is `/etc/config/dropbear.d/authorized_keys`, beside the dropbear
host key on the jffs2 partition, so keys survive a reflash. It only does
anything on an image whose dropbear is started with `-D /etc/config/dropbear.d`
-- odi-oss does; the vendor image does not read it. Mode 600, written whole.
Copying files to and from such an image is `scp -O` (dropbear speaks the
legacy scp protocol only); see odi-oss `docs/ACCESS.md`.

## Safety

`LAN_SDS_MODE` and `FIBER_MODE` are marked `never` in the schema, and those two
and `LAN_SPEED_MODE` (which has no row) are hardcoded in the generator
(`REFUSED`) **and** refused by the daemon whatever the schema says. A wrong SerDes mode takes out telnet,
SSH, the web UI and the exporter simultaneously — every one of them arrives over
that link — leaving a serial console behind soldered UART pads. One layer of
protection is not enough for that.

Identity keys (`GPON_SN`, `MAC_KEY`, PLOAM, …) are marked `identity`: lose them
and the OLT stops authenticating the ONU.

## Changing the ISP login

A wrong serial number, PLOAM password or LOID leaves the line down until someone sets the old
one back. So on an odi-oss image with the trial (`identity-trial.sh`) a Save of these four
keys in Config, Line stores nothing: the stick registers with the new values, watches the
line for ten minutes, and then stores them itself, or goes back to the stored ones by itself
(`web/identitytrial.js`, `/api/identity-trial`).

- **A band, not a dialog.** The address trial counts 90 seconds down in a dialog. This one can
  take a quarter of an hour, and the Status page is what one wants to see meanwhile. The band
  is in the header on every view, says what the stick does and for how long, and has *Keep now*
  (once the line came up) and *Go back now*. Once it is over the band says how it ended until
  *Dismiss*, and the page that started it puts a login that was not stored back in the fields,
  unless it was taken back with *Go back now* or another one was saved meanwhile.
- **The stick knows, the page asks.** All of it comes from the status of the script, so a reload
  or another browser shows the same. The page reads it once when it opens and before a save, and
  every 5 s only while a trial runs and the page is in view.
- **Which firmware has it.** The script is in older releases too, and its trial there could end
  on the new login on a dark line. Only the new one prints `seconds_left`, so that line decides.
  Without it, on a stock-based image and in a safe-mode boot (fibre off), the login is stored
  and applied as before. A status that does not come is an error: nothing is saved.
- **No light, no trial.** In the dark every login goes back, so a stick set up before its fibre
  is plugged in could never be given one. It is stored as before, and the page says so.
- **The login alone.** Saved with other keys, the others are stored as always and the login
  stays in the fields until the next Save: a trial that goes back has no other change to undo.
  OMCI changes saved before and never applied are applied by the trial, and the question says so.
- **One writer.** While a trial runs `/api/config` refuses the login keys, from the state file
  and without a fork. When the process that ends the trial is gone, they can be stored again: that
  is the way out when nothing else ends it.
- **The wizard and a restore store the login directly.** A new stick has no login that works to go
  back to, and a restore asks for each identity key. Both are refused while a trial runs, and the
  last step of the wizard says where the trial is.

## The setup wizard

A stick fresh from a flash has the vendor serial and no one has told it what
the ISP gave you. The wizard is a modal over the page, opened by the **Setup**
button in the header or by the page itself, and it asks the four things a new
stick needs, in order, in simple mode only (everything else stays in Config,
and *Skip, I'll use Config* is on every step):

1. **Admin access**: optionally, one SSH key. The web password is not asked
   here: while none is set the page is the password form alone and the wizard
   does not open, also from *Setup*. On a safe-mode boot that opened the
   default, after a save, where
   confd adds no key until the reboot, the step says so and offers no field.
   The key is added first, before the line settings, and a refusal stops the
   apply with nothing written, so Apply can be pressed again.
   The key goes through `POST /api/sshkeys` with the same `sshKeyProblem` as
   System, Access, checked against the keys already installed (`GET
   /api/sshkeys`), which the step shows as a count and comments so a stick that
   already has keys is not given a duplicate; the review says `add <type>
   <comment>` and never shows the key. ssh logs in as root with keys only; there
   is no ssh password, so the wizard asks for none.
2. **ISP login**: the serial (`valueProblem` of the `gponsn` type, live), the
   PLOAM password (optional) and, behind *My ISP gave me a LOID*, the LOID and
   its password. Fields are pre-filled with what the stick holds, except the
   secrets: a secret left empty is kept and never rewritten. The PLOAM password
   takes the forms the image takes (`docs/SETTINGS.md` of odi-oss: 20 hex digits,
   1 to 10 characters of text, `0x` and 2 to 20 hex digits) and is turned into
   the 20 hex digits the store accepts, text and short hex zero-padded the way
   `odi_gpon_parse_pw` pads them.
3. **VLAN**, as one question, each answer with the drawing of Config > VLAN
   (`drawing()` in `web/delivery.js`), which follows the VLAN ID as typed; the
   VLAN ID and priority fields sit right under *The stick tags it*. *My router tags the VLAN* is `VLAN_CFG_TYPE` 1 with
   `VLAN_MANU_MODE` 0 (transparent: with type 1 kept, as the image documents);
   *The stick tags it* is type 1, mode 1, a VLAN ID 1 to 4094 and a priority 0 to
   7; *Let the OLT decide* is `VLAN_CFG_TYPE` 0 (any type but 1 leaves the OLT
   class 171 rule in charge), and writes nothing when the stick is not in manual
   mode already. A stored priority above 7 counts as 0, as the image reads it.
   With two tags stored the step only keeps them (*Keep the two VLANs*, which
   writes nothing): Config > VLAN changes them, and tells of the restart. An
   outer VLAN left stored under the rules of the OLT is removed by the two
   manual choices, which would bring it back to life, and SVLAN_TPID_8100 is
   turned off by them, with the restart it takes in the warning.
4. **Review**: every key that differs, old to new, secrets as dots, the cost
   badge of each, the internet-drop warning for the identity keys and `vlanRisk`
   for the VLAN ones. Apply writes through the Config path (`withPairs` for the
   LOID pairs, `POST /api/config` with the identity confirmation, then
   `applyOmci`), only the keys that changed. A live view follows: the O1 to O5
   ladder from `/api/status`, the GEM ports the OLT provisioned (ME 268), the
   *On your router* line of Status (`routerSay()`, read with `services` once
   `omcicli state` and the GEM ports have not changed for three polls, since the
   OLT can still be writing the rules; a run that failed is asked again, and nothing is said in a MIB reset loop), and a
   hint when it stalls: with light and not at O5 after about 36 s, *usually a
   wrong serial number or PLOAM password*; LOS says there is no light.

**The marker.** `/etc/config/confd.setup`, a switch file owned by confd and
toggled through `/api/switch` like `omci-identity.on`, says the wizard was
completed or skipped. It is on the stick so it holds for every browser, and a
factory reset removes it, which is intended. No odi-oss key is involved.

**Auto-open** is exactly: no marker, the fibre has light, the ONU is not in O5.
The page decides from the `/api/status` it already polls (`lineFacts` in
`status.js`): *light* is no LOS or LOF asserted and a receive power at or above
the bottom of the Status scale; the state is the `(On)` of the diag line, `Initial State(O1)` to
`Emergency Stop State(O7)`. O5 writes the
marker silently and shows nothing. A fibre with no light does nothing and writes
nothing. Every way out of the wizard (Finish, Skip, the close button, Escape)
writes the marker; only closing the tab mid-wizard leaves it unset.

**A stick configured before the wizard** has no marker. If it is working (O5)
the first status read writes the marker and the wizard never shows. If it has
light but is not in O5 the wizard opens already filled with what the stick holds
(a stick set up by hand can review and leave, and nothing is written but the
marker). With the fibre down nothing happens until there is light. The factory
copy of the serial is not used as a signal: it can equal the working one.

**Accessibility.** The dialog is modal, the steps are in reading order with the
current one marked `aria-current`, focus moves to the step heading on every step,
errors are `role=alert` under their field, and the VLAN question is a radio
group. At phone width the footer buttons stack.

## Applying changes without a reboot

**On odi-oss**, `/etc/scripts/apply.sh` does it, and `/api/apply` runs it:
`network` re-applies both management addresses live, and `omci` sends SIGHUP to the running omcid, which rereads the store: a VLAN change
is rebuilt in place (the ONU stays in O5, so those keys are LIVE), while an
identity change deactivates the ONU, clears omcid's MIB and re-activates it so
the OLT provisions every service again with the settings as they are now --
which is why that class is INTERRUPTS INTERNET. omcid rereads the whole
store, so a save of VLAN keys alone, which the page applies at once, would
take along an identity change saved earlier and not applied. The page sends
that apply as `what=omci-live` (`apply.sh omci-live`): omcid then applies
nothing that re-registers, and with such a change waiting it applies nothing
at all (`deferred`). An apply.sh without the verb refuses it at its usage
line before it does anything (`unsupported`), and a confd older than the
page refuses the action with 400, which the page reads the same way: an
update puts the web files in place before the confd that reads them, and a
flag the old confd ignored would have been the full apply. Either way the
page says so and offers the Apply now that applies all pending OMCI changes;
the setup wizard stays on "Saved, not applied" until that worked, offers a
failed apply again, and holds its button until it is done writing the key,
the password and the marker, whether or not each write worked. After a live
apply its view is headed *Line status*, or *Registering with the OLT* when
that apply re-registered the ONU after all (`reregistered`, apply.sh exit 4).
apply.sh exits 0 as well when omcid is still at work at its limit, and says so
in its output: a live apply then reads *Not finished yet*, with a Try again that
finds out, and a full one *Started*, not *Applied*.
Closed with something stored and not applied, the wizard leaves its Apply now in the save bar.
While the page waits for the answer it says *Applying OMCI changes*, not that
the connections are rebuilt in place.
odi-oss `docs/SETTINGS.md` has the details and the measurements. The rest of
this section is the stock firmware.

On the stock firmware, config is read **once at boot** — `/etc/runomci.sh` builds the whole `omci_app`
command line from MIB keys and never re-reads them — so a write does not take
effect on its own. But a reboot is usually avoidable:

    kill $(pidof omci_app)
    PATH=$PATH:/etc/scripts /etc/runomci.sh

Measured on a live line: `omci_app` returns in ~6 s with a byte-identical
command line rebuilt from current config, the ONU comes back to O5, and an
established PPPoE session survives. Forwarding even continues *while* it is
dead, because the datapath is programmed in switch hardware.

The `PATH` is not optional: without `/etc/scripts` on it, `omci_app` reads a
zero MAC and exits with `GPON mac_check fail !!!!!!`, taking the ONU off the
line. That is why the schema carries an `apply` column — 20 keys are
`restart:omci`, and the rest are `unknown` until someone traces their consumer.

## Layout

```
src/main.c          listener and accept loop   (freestanding C, no libc)
src/routes.c        dispatch, and the config write path
src/http.c          request parsing, auth, the static-asset table
src/mib.c           the schema, validation, flash reads and writes
src/status.c        the diag scrape, the MAC table, the kernel log
src/omci.c          the OMCI MIB read path
src/firmware.c      partitions, the trial slot, the build manifest
src/sha256.c        SHA-256, HMAC, PBKDF2: the hash in the credential file
src/buffers.c       every static buffer, in one place
src/util.h          base64, JSON escaping, small string helpers
src/syscall.h       started as odi-sfp-exporter's; a fix to the shared parts belongs in both
web/                the UI: thirty-two ES modules, two pages (the UI, the sign-in page), one stylesheet
schema/keys.tsv     the keyspace, generated from a device
schema/meta.tsv     curated help: labels, options, ranges, dependencies
scripts/fixtures/   captured device output the checks run against
scripts/            build verification, schema drift, deploy
```

Nothing is fetched from a CDN. The stick has no route to the internet, so
anything loaded from one renders an unstyled page exactly when you need it
most. Body type is the system stack, zero bytes on flash, with tabular numerals
everywhere a figure appears. The one exception is the readout face, embedded in
`style.css` rather than fetched: B612 Bold, the typeface Airbus drew for
cockpit displays, subset to the glyphs a readout needs (digits, the minus sign,
`. , + %`, `dBm`, `°C`, `V`) &mdash; 2.4 KB of woff2, SIL Open Font License.
Monospace is for raw values only (MIB dumps, keys, hex), never for labels.

## The answer on Status

Status starts with one headline, `finding.head` of `web/linkcheck.js`, and under
it what it means and what to do. Rules for its words:

- It never says more than was read. *The line is up* needs services set up in the
  MIB, or traffic both ways; an image that does not report them gets *Connected to
  your ISP*. Traffic that is quiet or not measured yet is said in the line
  below, not in the headline.
- It changes with the state, not with the poll. It is a live region, and is written
  only when its text changes, so a screen reader says it once. Without an answer the
  outage bar speaks and the headline does not; the advice for a fault stays, since a
  router can switch the port off together with the light.
- The dot repeats the colour, the words carry the meaning.

Under the ladder, one sentence says what the stick does in the state (`STATE_SAYS`
in `web/status.js`, after the state descriptions of G.984.3 and what the driver
does); O5 has none, as the headline speaks for it. It stays when the link checks
show, which hide the older note there.

Under the *Registered* check, while it fails, one row says whether the PLOAM password
was in play (`pwSays()` in `web/linkcheck.js`, from `ploam_pw`). *Asked and sent* is
said when a Password message was pushed, which the driver does only for a request
directed to this ONU; it is not said to be accepted, as nothing on the stick knows
that. *Not asked* is said only when no request at all was received; the advice then
names the serial number and the identity, not the password. A request counted without
an answer may have been for another ONU, so nothing is said. The counts are since the
stick started, and the row says so.

The line *On your router* (`routerSay()` in `web/lanes.js`) is right or absent. It is
there only when every rule of `omcicli services` is readable and in force, none is
pending, refused or about to be replaced, and each upstream rule names the VLAN the
router sends and has a way back. With several services it names their VLANs and leaves
the choice to the provider, since omcid prints no name of a service; one whose tags
the stick changes is told by the VLAN on the fibre, the one an ISP names, and
what the router needs for it. It costs one
`services` run for each change of the MIB data sync, of the MIB resets, each new O5 (the
stick may have restarted with other settings), or an apply on this page
(`linkRouter()` in `web/app.js`); none while another view reads or the page is
hidden, and a run made for a router without an answer is used for it. A rule changed
from a shell or another browser with no change of the MIB shows after a reload.

*Last drop*, under *Line up*, is one quiet row about the last exit from O5 since
the stick restarted: time of day, cause in plain words and how long until O5
again, or that there was none. It is never coloured: what is wrong now is the
headline's to say. There is no list, and nothing is stored: confd picks the last
drop out of `/proc/odi_gpon/drops` (RAM of the kernel). The kernel renders that
whole file on each open, up to some 150 KB, so confd opens it only when the O5
transition totals of the status file changed, and keeps the result in its
own memory. It opens the file at most once in 15 s, as a flapping line moves
the totals at every poll; while a newer drop waits for that, the row is absent
rather than showing an older one as the last. A record that filled up in a
burst of drops may miss the lines of the later ones; the row then says it
dropped again and gives no duration. The stick gives the drop in seconds of uptime; the page turns it
into a time of day with the clock of the browser, so a stick without NTP shows
no wrong time. The first registration after a boot is not a drop.

## The look

A field instrument for one fibre line: see that the line is healthy at a
glance, and know what a change costs before making it. The receive level is
the one loud thing on the page; everything else is quiet on purpose.

Colour is taken from the objects the stick is plugged into, on a cool slate
ground (`#151C24` dark, `#EDF1F4` light, following `prefers-color-scheme` until
the header toggle picks one: `data-theme` on `<html>`, kept in localStorage as
`odi-theme`, set from the head before first paint),
and each colour means one thing everywhere:

| colour | from | means |
|---|---|---|
| `#E8B923` yellow | singlemode jacket | signal and light; INTERRUPTS INTERNET |
| `#1F9D6B` green | APC connector | healthy; LIVE |
| `#3B7DD8` blue | UPC connector | interactive; SERVICE RESTART |
| `#D64545` red | alarm | REBOOT; anything destructive |

Text uses a lighter (dark theme) or darker (light theme) tint of each, chosen
for WCAG AA against both the page and the badge ground; the blue of a primary
button is deepened to `#2E6BC6` so white text on it passes too.

Four deliberate choices worth keeping:

- **Optical power is drawn on a scale, not printed as a number.** The window on
  the scale is the class B+ range the optics is specified for (the ONU figures
  in ITU-T G.984.2 Amendment 1: launch +0.5 to +5 dBm, receive -27 to -8 dBm), and two
  dimension lines under it give the margin to each edge (sensitivity and
  overload for receive), the way a power meter shows it. A reading in the
  window but in its outer 16% at either end (about 3 dB of the 19 dB receive
  window, 0.7 dB of the 4.5 dB launch window) is flagged; one outside it says by how
  much. So &minus;23.01 dBm is judged rather than merely reported.
- **The receive level can be watched live**, for a hand on a connector. *Watch live*
  asks `/api/light` once a second, one request at a time, and draws the last two
  minutes under the meter, over the same zones as the meter, with the change since
  the start in words (`web/light.js`). The readings are an array in the open page: nothing is stored on
  the stick or in the browser. It stops by itself when nobody can be looking (the tab
  hidden, another view), when the stick is busy or restarting, when the session
  ended and after ten minutes, and the line then stays, frozen. It does not stop when
  answers fail: pulling the fibre makes many routers switch the port off, and that is
  when it is needed. Each request gives up after 3 s, after three in a row the page
  says that it keeps trying, and the level it started from, the best one and the time
  axis go on when the answers return. A second without
  light or without an answer is a gap in the line, never a zero.
- **O1 to O5 is rendered as a ladder.** It is the one thing on the page that is
  genuinely a sequence &mdash; an ONU climbs it on every registration &mdash; so
  it is the one place numbering earns its keep. Only O5 is green; the step the
  ONU stands on is yellow until then.
- **Forwarding shows throughput, not totals.** `omci_app` clears port 0's
  counters every performance-monitoring interval while port 2 runs free, so the
  running totals diverge wildly &mdash; 14 GB against 58 MB on a stick forwarding
  perfectly &mdash; and side by side that reads as a fault. Rates between refreshes
  mirror to within 0.1%, which is the actual test.
