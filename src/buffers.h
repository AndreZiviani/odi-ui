/*
 * The daemon's static buffers, declared in one place.
 *
 * Static, not stack: this is a single-threaded serial server and these would
 * otherwise be tens of kilobytes of stack in one frame. Keeping them together
 * is what makes the RAM budget legible -- roughly 260 KB of BSS, on a device
 * with about 1.5 MB free -- rather than something you have to add up across
 * six files.
 *
 * They are shared rather than per-module because they genuinely are: `schema`
 * is read both by the route that serves it and by the write path, and `values`
 * by both /api/values and /api/defaults. Scattering them would not make them
 * private, only harder to count.
 */

#ifndef CONFD_BUFFERS_H
#define CONFD_BUFFERS_H

/*
 * req holds a whole request, headers and body together. 4096 was not enough: a
 * save of a dozen keys with long values overran it, and the overrun did not
 * announce itself -- the body was simply truncated mid-value and written. It is
 * sized so that a realistic save fits with room to spare, and read_request
 * answers 413 rather than trimming anything that still does not.
 */
extern char req[16384];
extern char schema[45056];
extern char sett[20480];
/*
 * values holds `flash all cs` and `flash all hs` together. 24576 was enough for
 * this stick's own stores (about 6 KB and 3 KB), but a stick that ran a router
 * firmware before keeps that firmware's WAN and port-binding tables in the same
 * file: one at 30 KB filled the buffer with the cs store alone, and everything
 * after the cut -- the odi-only keys and the whole hs store, GPON_SN and
 * ELAN_MAC_ADDR among them -- was dropped without a word. load_values now
 * refuses a dump that fills it rather than serving the part that fit.
 */
extern char values[65536];
extern char status[16384];
/*
 * The OMCI dumps are the largest thing this daemon holds. A provisioned line's
 * ME 171 alone runs to a few kilobytes, and `mib get all` will exceed anything
 * reasonable -- which is why the route reports truncation rather than pretending
 * a short answer is a complete one.
 */
extern char omci[32768];
extern char authbuf[256];
extern char hdrbuf[512];
extern char credbuf[256];
extern char filebuf[65536];
/*
 * The write path's two optional tables live in filebuf. Its other users are
 * the static-file route, the firmware upload and page, and the diag bundle,
 * and none of them runs while handle_write() does, so the tables need no RAM
 * of their own. Their own arrays were 48 KB of BSS. meta.tsv is about 40 KB and
 * consumers.tsv about 15 KB. META_CAP grew from 32768 to 36864 when the help
 * text of DNS_SERVERS filled the old size, to 40960 when meta.tsv was within
 * 2 bytes of 36864, and to 45056 when it passed 40960; the two tables still fit
 * filebuf (the static assertion in buffers.c), so it costs no RAM there.
 * schema[] holds meta.tsv too and grew with it. read_file keeps one byte of
 * the cap for the NUL, and a table that does not fit loses its tail.
 */
#define META_BUF  filebuf
#define META_CAP  45056
#define CONS_BUF  (filebuf + META_CAP)
#define CONS_CAP  16384

/* Defined in buffers.c for the compiler, which calls it by name; main.c
 * clears the request buffer with it. */
void *memset(void *dst, int c, unsigned long n);

#endif /* CONFD_BUFFERS_H */
