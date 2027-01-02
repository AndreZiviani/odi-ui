/*
 * Boot selection and the firmware view.
 *
 * U-Boot keeps a one-shot trial slot, and using it is the difference between an
 * experiment and a site visit: sw_tryactive boots a partition ONCE with the
 * watchdog armed, and an image that does not come up is reverted unattended.
 * Writing sw_commit straight away makes an unproven image permanent instead.
 */

#ifndef CONFD_FIRMWARE_H
#define CONFD_FIRMWARE_H

void emit_firmware_json(int fd);
void emit_firmware_body(int fd);
int nv_set(const char *key, const char *value);
/* 1 when kernel partition k<p> ('0' or '1') holds a uImage whose header and
 * data CRCs verify, i.e. one U-Boot's bootm would accept. */
int slot_kernel_ok(char p);
/* GET /api/flash-backup: answers, or forks the child that answers. */
void emit_flash_backup(int fd);
/* 1 while the child of the last flash backup is alive. */
int flash_backup_running(void);
/* The bound on that child, in seconds; main() lets make smoke shorten it. */
extern unsigned long flash_backup_max_s;
/*
 * Commit the running slot the one safe way: `nv commit <slot>` (odi-oss nv),
 * which refuses a slot that is not the running one and writes BOTH copies of
 * the environment, read back. A plain `nv setenv sw_commit` writes one copy,
 * which leaves the other naming the previous slot.
 *
 * Returns 1 when committed, 0 when nv refused or failed (msg holds what it
 * said), and -1 when this nv has no commit verb (the stock one): the caller
 * decides what that means. msg is always a NUL-terminated string.
 */
/* Whether fwu_starter.sh has a write running (state file says so and its pid is alive). */
int fwu_running(void);
int nv_commit(const char *slot, char *msg, unsigned long cap);
/* Rewrite /var/run/odi-slot from the environment. 1 when it ran and exited 0. */
int slot_state_refresh(void);
/* One U-Boot variable, by name. Returns 0 if it is not set. */
int nv_get(const char *key, char *out, unsigned long cap);
/* The same from the other environment copy; 0 as well on a stock nv, -1
 * when nv did not answer in time or could not read a copy in full. */
int nv_fallback_get(const char *key, char *out, unsigned long cap);
/* argv[0] of this process, set by main(): the path the launcher ran. An
 * override deployed by scripts/deploy.sh runs from /etc/config/confd/, the
 * image copy from /bin/confd. Reported so the page can tell the two apart by
 * where the binary came from, not by comparing build ids -- a local build
 * stamps the manifest `confd=local`, which matches no id at all. */
extern const char *confd_exe;

#endif /* CONFD_FIRMWARE_H */
