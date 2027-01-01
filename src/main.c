/*
 * Process entry: bind, then serve one connection at a time, forever. The one
 * answer sent outside this loop is the flash backup, which a child sends
 * (firmware.c).
 *
 * Single-threaded and serial is a deliberate choice and it cuts both ways. It
 * makes the failed-auth delay a hard GLOBAL rate limit rather than a per
 * connection one -- an attacker cannot open more sockets to go faster -- and it
 * means one peer that connects and never sends would block everything, which is
 * what the receive timeout here is for.
 */

#include "confd.h"
#include "buffers.h"
#include "routes.h"
#include "firmware.h"
#include "status.h"
#include "cfgfiles.h"

/* The client output buffer, see write_all in syscall.h. */
char outbuf[OUTBUF];
unsigned long out_len;
int out_fd = -1;
int out_err;

static unsigned long parse_u16(const char *s, unsigned long fallback)
{
	unsigned long v = 0, i;

	if (!s || !s[0])
		return fallback;
	for (i = 0; s[i]; i++) {
		if (s[i] < '0' || s[i] > '9')
			return fallback;
		v = v * 10 + (unsigned long)(s[i] - '0');
		if (v > 65535)
			return fallback;
	}
	return v ? v : fallback;
}

int main(int argc, char **argv)
{
	unsigned long port = parse_u16(argc > 1 ? argv[1] : 0, DEFAULT_PORT);
	long one = 1;

	if (argc > 0 && argv[0])
		confd_exe = argv[0];
	/* A second argument moves the hwmon directory, for make smoke only: /sys
	 * cannot be stubbed in the container. The image starts confd with the port alone. */
	if (argc > 2 && argv[2] && argv[2][0])
		hwmon_root = argv[2];
	/* A third argument shortens the bound on a flash backup, for the same
	 * reason: make smoke cannot wait the real one out. */
	if (argc > 3 && argv[3])
		flash_backup_max_s = parse_u16(argv[3], FLASH_BACKUP_MAX_S);
	/* A fourth one, for make smoke only: any value makes a file restore
	 * behave as on a full config partition, which the container cannot be. */
	if (argc > 4 && argv[4])
		cfg_reserve_kb = ~0UL / 2;

	/*
	 * Ignore SIGPIPE, or the first client to hang up mid-response kills the
	 * server. Writing to a socket whose peer has closed raises it, and the
	 * default action is to terminate — with no libc there is nothing
	 * installing a handler on our behalf.
	 *
	 * This is not theoretical and it is not rare: curl reads a response to
	 * the end, but a browser cancels requests, reloads mid-load and closes
	 * tabs constantly. Reproduced by asking for the 25 KB schema and closing
	 * the socket immediately — the daemon was gone before the next request.
	 * write_all already stops on a short write, so the EPIPE return is
	 * handled; it was only the signal that was fatal.
	 */
	sig_ignore(SIGPIPE);
	long fd, conn;
	unsigned char addr[16];
	unsigned long i;

	for (i = 0; i < sizeof(addr); i++)
		addr[i] = 0;
	/* sin_family is host order, sin_port network order — the same thing on
	 * this big-endian CPU, so there is no htons anywhere in this file. */
	addr[1] = AF_INET;
	addr[2] = (unsigned char)((port >> 8) & 0xff);
	addr[3] = (unsigned char)(port & 0xff);

	fd = syscall3(__NR_socket, AF_INET, SOCK_STREAM, 0);
	if (fd < 0) {
		put("socket() failed\n");
		return 1;
	}
	__syscall6(__NR_setsockopt, fd, SOL_SOCKET, SO_REUSEADDR,
		   (long)&one, sizeof(one), 0);
	if (syscall3(__NR_bind, fd, (long)addr, sizeof(addr)) < 0) {
		put("bind() failed -- port already in use?\n");
		return 1;
	}
	if (syscall3(__NR_listen, fd, BACKLOG, 0) < 0) {
		put("listen() failed\n");
		return 1;
	}

	for (;;) {
		/* struct timeval: seconds, microseconds — two longs here. */
		long tv[2];

		conn = syscall3(__NR_accept, fd, 0, 0);
		if (conn < 0) {
			/*
			 * Back off instead of retrying flat out. A transient
			 * EINTR costs a second; a sticky one -- EMFILE from a
			 * descriptor leak, or ENOBUFS under memory pressure --
			 * would otherwise spin this loop at full speed on a
			 * ~300 BogoMIPS core, starving omci_app and the
			 * exporter. Nothing logs it and nothing exits, so the
			 * only symptom would be a stick that goes slow and
			 * stays slow.
			 */
			sleep_s(1);
			continue;
		}

		/*
		 * Bound how long one client can hold the server.
		 *
		 * This is single-threaded and serial, which the auth path uses
		 * deliberately as a global rate limit -- but it also means a
		 * peer that connects and never sends blocks every other request
		 * for as long as it likes. A port scanner holding a socket
		 * open, or a client whose network drops between connect and
		 * send, took the config UI down with no error and no log.
		 *
		 * The send timeout matters for the same reason in the other
		 * direction: a client that stops reading mid-response would
		 * otherwise block the write.
		 */
		tv[0] = 15;
		tv[1] = 0;
		__syscall6(__NR_setsockopt, conn, SOL_SOCKET, SO_RCVTIMEO,
			   (long)tv, sizeof(tv), 0);
		__syscall6(__NR_setsockopt, conn, SOL_SOCKET, SO_SNDTIMEO,
			   (long)tv, sizeof(tv), 0);

		/* Before anything forks: a child an earlier request gave up on. */
		reap_leftovers();
		out_fd = (int)conn;
		out_len = 0;
		out_err = 0;
		serve((int)conn);
		out_flush();
		/* A request can hold the password: in a Basic header, in the
		 * sign-in form, in a password save. It does not stay in the
		 * buffer until the next request happens to overwrite it. */
		memset(req, 0, sizeof(req));
		out_fd = -1;
		syscall3(__NR_close, conn, 0, 0);
	}
}
