/*
 * The files of the config partition in the settings backup, and the one route
 * that writes them back. See cfgfiles.c.
 */

#ifndef CONFD_CFGFILES_H
#define CONFD_CFGFILES_H

/* The most one file may be, in a backup and in a restore. */
#define CFG_FILE_MAX    (32u * 1024u)
/* The most one backup carries, all files together, and how many. */
#define CFG_TOTAL_MAX   (256u * 1024u)
#define CFG_COUNT_MAX   32u
/* What a restore leaves free on the config partition, in KB: jffs2 needs
 * room to collect garbage, and every other writer of the partition shares it. */
#define CFG_RESERVE_KB  32u

/* CFG_RESERVE_KB, or more for make smoke (the third test argument, main.c). */
extern unsigned long cfg_reserve_kb;

/* Append the file blocks and the end line to the backup being sent. */
void cfgfiles_emit(int conn);

/* POST /api/restore-file. `body` holds the first `have` of `want` bytes. */
void cfgfiles_restore(int conn, const char *query, const char *body,
		      unsigned long have, unsigned long want);

#endif /* CONFD_CFGFILES_H */
