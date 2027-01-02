/*
 * Started as a copy of odi-sfp-exporter/src/syscall.h and has since diverged:
 * confd needs a child's exit status (wait_exitcode, run_to_buf_ex) and the
 * MIPS socket-timeout constants, neither of which the exporter has any use for.
 *
 * Kept as a copy rather than a submodule: it is one header, it changes rarely,
 * and a submodule for it would cost every clone more than the duplication does.
 * A fix to the SHARED parts -- the syscall stubs, read_file, close_inherited,
 * sig_ignore -- belongs in both. The additions above do not.
 *
 * The poll()-with-timeout drain (drain_bounded/kill_and_reap) is one of the
 * shared parts, ported back from the exporter's own fix for the same failure
 * mode: a child (omcicli, diag, flash, apply.sh) that stops answering used to
 * leave run_to_buf_ex/run_script_to_buf parked in read()/waitpid() forever.
 * confd is single-threaded and serial, so that hangs every OTHER route too,
 * not just the one that forked the wedged child -- worse here than in the
 * exporter, which at least degrades one metric at a time.
 */
/*
 * Minimal o32 MIPS syscall layer, shared by the freestanding binaries here.
 *
 * o32 convention: number in $v0, args in $a0-$a3, `syscall`, result in $v0 with
 * $a3 non-zero on error. Numbers are offset by 4000.
 */

#ifndef ODI_SYSCALL_H
#define ODI_SYSCALL_H

#define __NR_exit  4001
#define __NR_read  4003
#define __NR_write 4004
#define __NR_open  4005
#define __NR_chmod 4015
#define __NR_stat64 4213
#define __NR_unlink 4010
#define __NR_rename 4038
#define __NR_fsync  4118
#define __NR_close 4006
#define __NR_lseek 4019
#define SEEK_SET 0
#define __NR_ioctl 4054

#define __NR_fork       4002
#define __NR_waitpid    4007
#define __NR_execve     4011
#define __NR_dup2       4063
/* pipe2, not pipe. On MIPS the raw pipe(2) returns the second descriptor in
 * $v1 rather than writing both through the pointer, and this syscall layer
 * only ever returns $v0. pipe2 uses the ordinary pointer form on every
 * architecture. It needs Linux 2.6.27; the stick runs 2.6.30.9, and the number
 * below is from Realtek's own asm/unistd.h for this kernel (4000 + 328). */
#define __NR_pipe2      4328
#define __NR_nanosleep  4166
/*
 * klogctl(2). The kernel ring buffer is the only log this device keeps -- there
 * is no syslogd and no dmesg applet -- and the obvious `cat /proc/kmsg` is the
 * wrong way to it: that CONSUMES the buffer and blocks waiting for more, so a
 * page refresh would eat the messages and then hang. Action 3, READ_ALL, copies
 * the buffer without clearing it.
 */
#define __NR_syslog     4103
#define SYSLOG_READ_ALL 3
#define __NR_rt_sigaction 4194
#define __NR_kill       4037
#define __NR_alarm       4027
#define __NR_setpriority 4097
#define __NR_setpgid    4057
/* flock(2), o32 number 4000 + 143; operation bits are the generic ones. */
#define __NR_flock      4143
#define LOCK_EX         2
#define LOCK_NB         4
#define LOCK_UN         8
#define EAGAIN_MIPS     11
#define __NR_poll       4188
#define __NR_clock_gettime 4263
#define CLOCK_REALTIME  0
#define CLOCK_MONOTONIC 1

#define SIGPIPE 13
#define SIG_IGN 1
#define SIGKILL 9
#define SIGTERM 15

/* struct pollfd and POLLIN are the same shape/value on every Linux arch --
 * poll(2) has no MIPS-specific divergence, unlike the socket/IPC calls
 * elsewhere in this file. Confirmed against the same kernel headers used for
 * the other constants here; see kb/systems/mips-o32-syscall-abi-traps.md for
 * the ones that DO diverge. */
struct pollfd {
	int fd;
	short events;
	short revents;
};
#define POLLIN 0x0001
#define POLLHUP 0x0010

#define __NR_socket     4183
#define __NR_bind       4169
#define __NR_listen     4174
#define __NR_accept     4168
#define __NR_getpeername 4171
#define __NR_getsockname 4172
#define __NR_setsockopt 4181

/* MIPS O_* are not the generic values either: O_CREAT is 0x100, not 0x40.
 * Verified against <fcntl.h> for mips-linux-gnu. */
#define O_RDONLY 0
#define O_WRONLY 1
#define O_CREAT  0x100
#define O_TRUNC  0x200
#define O_EXCL   0x400

/*
 * MIPS does not use the generic socket ABI values. All three of these differ
 * from x86/ARM and are silent if wrong: SOCK_STREAM and SOCK_DGRAM are swapped,
 * and SOL_SOCKET is the BSD 0xffff rather than 1. Verified against
 * <bits/socket_type.h> and <asm/socket.h> for mips-linux-gnu.
 */
#define AF_INET       2
#define SOCK_STREAM   2       /* generic ABI says 1 */
#define SOL_SOCKET    65535   /* generic ABI says 1 */
#define SO_REUSEADDR  4

/*
 * The two timeouts are MIPS values too (0x1005/0x1006 against the generic
 * 20/21). Both take a `struct timeval`, which is two longs on this 32-bit
 * target.
 *
 * A wrong constant here fails safe: setsockopt returns -1, nothing checks it,
 * and the socket keeps the blocking behaviour it has always had. So this cannot
 * break a stick that boots -- it can only fail to fix the hang it is for.
 */
#define SO_SNDTIMEO   4101    /* 0x1005 */
#define SO_RCVTIMEO   4102    /* 0x1006 */

/* Defined in start.S — only setsockopt needs more than three arguments. */
extern long __syscall6(long n, long a, long b, long c, long d, long e, long f);

/*
 * Lifted from musl's MIPS syscall_arch.h (MIT licensed, as is this file):
 * loading $v0 inside the asm — rather than trusting a register-asm variable to
 * survive until the syscall — and this exact clobber list are both
 * load-bearing.
 */
#define SYSCALL_CLOBBERS \
	"$1", "$3", "$8", "$9", "$10", "$11", "$12", "$13", \
	"$14", "$15", "$24", "$25", "hi", "lo", "memory"

static long syscall3(long n, long a, long b, long c)
{
	register long r4 __asm__("$4") = a;
	register long r5 __asm__("$5") = b;
	register long r6 __asm__("$6") = c;
	register long r7 __asm__("$7");
	register long r2 __asm__("$2");

	__asm__ __volatile__ (
		"addu $2, $0, %2 ; syscall"
		: "=&r"(r2), "=r"(r7)
		: "ir"(n), "r"(r4), "r"(r5), "r"(r6)
		: SYSCALL_CLOBBERS);

	return (r7 && r2 > 0) ? -r2 : r2;
}

/*
 * Ignore a signal.
 *
 * rt_sigaction rather than signal(2): __NR_signal (4048) is accepted by this
 * kernel and does nothing — verified by sending SIGPIPE to a process that had
 * supposedly ignored it and watching it die anyway.
 *
 * MIPS lays struct sigaction out differently from every other architecture:
 * sa_flags comes FIRST, then sa_handler, then the mask. Getting that backwards
 * installs the handler as the flags word and silently does nothing, which is
 * exactly the sort of failure this file exists to document.
 *
 *     struct sigaction { unsigned int sa_flags; void *sa_handler; sigset_t sa_mask; };
 *
 * sigsetsize is _NSIG/8 = 16 on this target.
 */
/*
 * Close every descriptor above stderr in a freshly forked child.
 *
 * Without this a child inherits whatever the parent had open — including, in a
 * server, the accepted client socket. A long-lived grandchild then holds that
 * socket open and the client never sees EOF: observed as POST /api/apply
 * returning its JSON and then hanging until the client's own timeout, because
 * the restarted omci_app was still holding the connection.
 *
 * 3..63 rather than a real enumeration: there is no closefrom() here and no
 * /proc walk worth doing in a fork, and this server never has that many open.
 */
__attribute__((unused)) static void close_inherited(void)
{
	long fd;

	for (fd = 3; fd < 64; fd++)
		syscall3(__NR_close, fd, 0, 0);
}

/* Back to the default action. An ignored signal survives execve, so every
 * child of this daemon would otherwise run with SIGPIPE ignored and see EPIPE
 * where a `cmd | head` in a script expects to be killed. */
__attribute__((unused)) static void sig_default(long signum)
{
	long act[6];
	unsigned long i;

	for (i = 0; i < 6; i++)
		act[i] = 0;
	__syscall6(__NR_rt_sigaction, signum, (long)act, 0, 16, 0, 0);
}

__attribute__((unused)) static long sig_ignore(long signum)
{
	long act[6];
	unsigned long i;

	for (i = 0; i < 6; i++)
		act[i] = 0;
	act[0] = 0;            /* sa_flags  */
	act[1] = SIG_IGN;      /* sa_handler */

	return __syscall6(__NR_rt_sigaction, signum, (long)act, 0, 16, 0, 0);
}

__attribute__((unused)) static unsigned long str_len(const char *s)
{
	unsigned long n = 0;
	while (s[n])
		n++;
	return n;
}

/*
 * Milliseconds on the monotonic clock, modulo 2^32: only ever subtracted from
 * an earlier reading, so the wrap (about 49 days) cancels out. 0 when the
 * clock cannot be read, which makes every elapsed time 0 and a deadline built
 * on it never fire: the poll() each wait also carries is then the only bound,
 * which is what the daemon had before the deadlines existed.
 */
__attribute__((unused)) static unsigned long mono_ms(void)
{
	long ts[2];

	if (syscall3(__NR_clock_gettime, CLOCK_MONOTONIC, (long)ts, 0) < 0)
		return 0;
	return (unsigned long)ts[0] * 1000UL + (unsigned long)ts[1] / 1000000UL;
}

/* Seconds since the epoch on the wall clock; 0 when it cannot be read. */
__attribute__((unused)) static unsigned long wall_s(void)
{
	long ts[2];

	if (syscall3(__NR_clock_gettime, CLOCK_REALTIME, (long)ts, 0) < 0)
		return 0;
	return (unsigned long)ts[0];
}

/*
 * Wait until `fd` can be read, for at most `ms`. 1 when it can (data, EOF or
 * an error: the read says which), 0 on timeout.
 */
__attribute__((unused)) static int wait_readable(int fd, long ms)
{
	struct pollfd pfd;

	pfd.fd = fd;
	pfd.events = POLLIN;
	pfd.revents = 0;
	return syscall3(__NR_poll, (long)&pfd, 1, ms) > 0;
}

static long write_direct(int fd, const char *buf, unsigned long len)
{
	unsigned long done = 0;

	while (done < len) {
		long n = syscall3(__NR_write, fd, (long)(buf + done), len - done);

		if (n <= 0)
			return n;
		done += (unsigned long)n;
	}
	return (long)done;
}

/*
 * What goes to the client is gathered in outbuf and sent OUTBUF bytes at a
 * time.
 *
 * The JSON emitters write a token at a time, and put_json_str a byte at a
 * time, each one its own write(). Measured on the stick: the 31 KB of
 * /api/schema took 0.22 s and the 30 KB of /api/meta 0.31 s, almost all of it
 * in those syscalls, and the page asks for both at once from a server that
 * answers one request after another.
 *
 * main.c points out_fd at the connection around serve() and flushes after it.
 * Any other descriptor (a pipe to a child, a file) is written straight
 * through. out_flush() also runs before a fork and before a sleep, so an
 * answer written ahead of an action still leaves first: the reboot route
 * answers, then forks the delayed reboot.
 *
 * Once a send fails (the peer went away, or stopped reading for the whole
 * send timeout) the rest of that response is dropped, instead of waiting
 * out the timeout again for every chunk.
 */
#define OUTBUF 4096
extern char outbuf[OUTBUF];
extern unsigned long out_len;
extern int out_fd;
extern int out_err;

__attribute__((unused)) static void out_flush(void)
{
	if (out_len && !out_err &&
	    write_direct(out_fd, outbuf, out_len) != (long)out_len)
		out_err = 1;
	out_len = 0;
}

static long write_all(int fd, const char *buf, unsigned long len)
{
	unsigned long i;

	if (fd < 0 || fd != out_fd)
		return write_direct(fd, buf, len);
	if (out_err)
		return -1;
	if (out_len + len > OUTBUF) {
		out_flush();
		if (out_err)
			return -1;
		if (len >= OUTBUF) {
			long n = write_direct(fd, buf, len);

			if (n != (long)len)
				out_err = 1;
			return n;
		}
	}
	for (i = 0; i < len; i++)
		outbuf[out_len + i] = buf[i];
	out_len += len;
	return (long)len;
}

__attribute__((unused)) static void put_fd(int fd, const char *s)
{
	write_all(fd, s, str_len(s));
}

/* Unbuffered by construction — every put() is its own write syscall, which is
 * output already on the wire survives a SIGILL, which is what made mapping
 * this CPU possible in the first place. */
__attribute__((unused)) static void put(const char *s)
{
	write_all(1, s, str_len(s));
}

/*
 * Read a whole small file. Returns bytes read, or negative on error. Used for
 * /proc entries, which are generated on read and always small.
 */
__attribute__((unused)) static long read_file(const char *path, char *buf, unsigned long cap)
{
	long fd = syscall3(__NR_open, (long)path, O_RDONLY, 0);
	unsigned long got = 0;

	if (fd < 0)
		return fd;

	while (got + 1 < cap) {
		long n = syscall3(__NR_read, fd, (long)(buf + got), cap - got - 1);

		if (n < 0) {
			syscall3(__NR_close, fd, 0, 0);
			return n;
		}
		if (n == 0)
			break;
		got += (unsigned long)n;
	}

	syscall3(__NR_close, fd, 0, 0);
	buf[got] = 0;
	return (long)got;
}

/*
 * Write a whole small file, then set its mode explicitly.
 *
 * The chmod is not redundant. open()'s mode argument applies only when the file
 * is CREATED, so rewriting a credential file that already exists world-readable
 * would leave it world-readable -- and the one caller here is exactly that
 * case. Returns 0 on success, negative on error.
 */
__attribute__((unused)) static long write_file(const char *path, const char *buf,
					       unsigned long len, long mode)
{
	long fd = syscall3(__NR_open, (long)path, O_WRONLY | O_CREAT | O_TRUNC, mode);
	long n;

	if (fd < 0)
		return fd;
	n = write_all((int)fd, buf, len);
	syscall3(__NR_close, fd, 0, 0);
	if (n < 0 || (unsigned long)n != len)
		return -1;
	return syscall3(__NR_chmod, (long)path, mode, 0);
}

/*
 * The permission bits of a file (07777), or negative on error. stat64 of
 * MIPS o32: st_dev and three pad words, the 64-bit st_ino, then st_mode at
 * byte 24 (arch/mips/include/uapi/asm/stat.h). The buffer is larger than
 * the structure and 8-byte aligned.
 */
__attribute__((unused)) static long file_mode(const char *path)
{
	unsigned long long st[20];
	long r = syscall3(__NR_stat64, (long)path, (long)st, 0);

	if (r < 0)
		return r;
	return (long)(((const unsigned int *)st)[6] & 07777);
}

/*
 * Replace a file whole or not at all: write `path.new`, fsync, rename over.
 *
 * write_file truncates first, so a power cut between the truncate and the
 * write leaves an empty file. For confd.auth an empty file means "no
 * credential", which falls back to the default one (the UI then opens to
 * admin:admin by accident, not by a reset); for authorized_keys it is a stick
 * with no way in. A rename within one filesystem is atomic on jffs2, the same
 * trick the image `flash` script uses. The temp name sits beside the target,
 * never in /tmp, so it is the same filesystem.
 */
__attribute__((unused)) static long write_file_atomic(const char *path, const char *buf,
						      unsigned long len, long mode)
{
	char tmp[160];
	unsigned long n = 0, k;
	long fd, w;

	for (k = 0; path[k] && n + 5 < sizeof(tmp); k++)
		tmp[n++] = path[k];
	if (path[k])
		return -1;
	tmp[n++] = '.'; tmp[n++] = 'n'; tmp[n++] = 'e'; tmp[n++] = 'w'; tmp[n] = 0;

	syscall3(__NR_unlink, (long)tmp, 0, 0);
	fd = syscall3(__NR_open, (long)tmp, O_WRONLY | O_CREAT | O_EXCL, mode);
	if (fd < 0)
		return fd;
	w = write_all((int)fd, buf, len);
	if (w < 0 || (unsigned long)w != len || syscall3(__NR_fsync, fd, 0, 0) < 0 ||
	    syscall3(__NR_chmod, (long)tmp, mode, 0) < 0) {
		syscall3(__NR_close, fd, 0, 0);
		syscall3(__NR_unlink, (long)tmp, 0, 0);
		return -1;
	}
	syscall3(__NR_close, fd, 0, 0);
	if (syscall3(__NR_rename, (long)tmp, (long)path, 0) < 0) {
		syscall3(__NR_unlink, (long)tmp, 0, 0);
		return -1;
	}
	return 0;
}

/*
 * Read the kernel ring buffer without consuming it. Returns bytes, or negative.
 */
__attribute__((unused)) static long read_klog(char *buf, unsigned long cap)
{
	long n = syscall3(__NR_syslog, SYSLOG_READ_ALL, (long)buf, (long)(cap - 1));

	if (n < 0)
		return n;
	buf[n] = 0;
	return n;
}

/* Decimal formatting by hand: printf would drag in a libc we do not link, and
 * the float formats would drag in soft-float support with it. */
__attribute__((unused)) static void put_u32_fd(int fd, unsigned long v)
{
	char tmp[11];
	int i = 0;

	if (v == 0) {
		put_fd(fd, "0");
		return;
	}
	while (v && i < (int)sizeof(tmp)) {
		tmp[i++] = (char)('0' + (v % 10));
		v /= 10;
	}
	while (i--)
		write_all(fd, &tmp[i], 1);
}

/*
 * Decode a waitpid status into an exit code: 0-255 for a normal exit, -1 for a
 * child killed by a signal or one that never exited at all.
 *
 * Without this, "did the child succeed?" gets answered by how many bytes it
 * printed, and a failed execve -- which exits 127 silently -- reads as success.
 */
static long wait_exitcode(long status)
{
	if ((status & 0x7f) != 0)
		return -1;                 /* killed by a signal */
	return (status >> 8) & 0xff;
}

#define WNOHANG 1

/*
 * SIGKILL a child that is past its bound and reap it. Every bounded wait below
 * ends here on expiry, instead of leaving the parent parked in read() or
 * waitpid() forever.
 *
 * confd is single-threaded and serial: one wedged child (see drain_bounded)
 * does not just fail its own route, it freezes every OTHER request behind it,
 * because the daemon never gets back to accept(). See AGENTS.md, "Every wait
 * on another process is bounded".
 *
 * With term_ms the child leads a process group of its own (run_to_buf_term):
 * the whole group gets SIGTERM, the child has term_ms to clean up and exit,
 * and then what is left of the group gets the SIGKILL. The group and not the
 * child alone, because a shell runs its trap only once the command it waits
 * for has ended.
 */
static void kill_and_reap(long pid, long term_ms)
{
	long status = 0;
	long waited, gone = 0;
	int i;

	if (term_ms > 0) {
		syscall3(__NR_kill, -pid, SIGTERM, 0);
		for (waited = 0; !gone && waited < term_ms; waited += 20) {
			gone = syscall3(__NR_waitpid, pid, (long)&status, WNOHANG);
			if (!gone)
				syscall3(__NR_poll, 0, 0, 20);
		}
		syscall3(__NR_kill, -pid, SIGKILL, 0);
		if (gone)
			return;
	}
	syscall3(__NR_kill, pid, SIGKILL, 0);
	/* Bounded too: a child in uninterruptible sleep (a wedged driver) does
	 * not die at once, and a blocking waitpid() would park the daemon
	 * behind it all the same. About a second, then it is left to
	 * reap_leftovers(). */
	for (i = 0; i < 50; i++) {
		if (syscall3(__NR_waitpid, pid, (long)&status, WNOHANG) != 0)
			return;		/* reaped, or not ours any more */
		syscall3(__NR_poll, 0, 0, 20);
	}
}

/*
 * Reap what kill_and_reap() gave up on and has exited since. For the accept
 * loop only: between two requests every other child has been waited for, so
 * any pid will do, and no caller is left whose exit status this could take.
 */
__attribute__((unused)) static void reap_leftovers(void)
{
	long status = 0;

	while (syscall3(__NR_waitpid, -1, (long)&status, WNOHANG) > 0)
		;
}

/* How long a child that has closed its output may take to exit. */
#define REAP_MS 2000

/*
 * Wait for a child that has closed its output to exit, for at most `ms`.
 * Returns 1 and the raw status in *status when it exited, 0 when it did not
 * and was killed. A child that closes stdout is normally gone
 * within a few milliseconds; one that is not is stuck, and a blocking
 * waitpid() would take the daemon with it.
 */
static int reap_bounded(long pid, long ms, long *status, long term_ms)
{
	long waited = 0;

	for (;;) {
		long r = syscall3(__NR_waitpid, pid, (long)status, WNOHANG);
		long ts[2];

		if (r == pid)
			return 1;
		if (r < 0) {
			/* Already reaped, or not ours: nothing to wait for, and
			 * no status either. Say "killed" rather than leave the
			 * caller's zero, which reads as a clean exit 0. */
			*status = 0x7f;
			return 1;
		}
		if (waited >= ms)
			break;
		ts[0] = 0;
		ts[1] = 20 * 1000000L;
		syscall3(__NR_nanosleep, (long)ts, 0, 0);
		waited += 20;
	}
	kill_and_reap(pid, term_ms);
	return 0;
}

/*
 * Drain a pipe into buf, bounded by one deadline of timeout_ms from the call:
 * each read is gated by poll() for what is left of it, so a child that goes
 * silent and one that keeps writing are both caught and killed instead of
 * waited for. When the clock cannot be read (mono_ms() is then 0) nothing is
 * ever used up, and the bound is timeout_ms of silence.
 *
 * Found on hardware in the sibling exporter (odi-sfp-exporter, rc3, ISP1,
 * 2026-09-28): omcid can stop answering its command queue after a respawn
 * bug, and a child talking to it then never exits -- a blind read() never
 * returns, so the single-threaded HTTP server never gets back to accept()
 * and the whole daemon looks dead, even though it is merely stuck waiting on
 * one child. Every child confd forks now goes through this bound.
 *
 * Returns bytes read; *timed_out is set separately because the caller cannot
 * tell a timeout from a short answer from the byte count alone, and a
 * timeout must not be reported to the browser as "the command ran and said
 * nothing".
 */
static long drain_bounded(int fd, long pid, char *buf, unsigned long cap,
			  int timeout_ms, int *timed_out, long term_ms)
{
	unsigned long got = 0, t0 = mono_ms();

	*timed_out = 0;
	for (;;) {
		struct pollfd pfd;
		long left = timeout_ms - (long)(mono_ms() - t0);
		long pr, n;
		char sink[256];

		pfd.fd = fd;
		pfd.events = POLLIN;
		pfd.revents = 0;
		pr = syscall3(__NR_poll, (long)&pfd, 1, left > 0 ? left : 0);
		/* Past the deadline a hung-up pipe is still read to its end:
		 * the child is done writing, this daemon may only have come
		 * late, and with no writer left there is no more than the pipe
		 * holds. */
		if (pr <= 0 || (left <= 0 && !(pfd.revents & POLLHUP))) {
			/* 0: the deadline has passed. <0: poll itself
			 * failed -- treat the same way rather than spin. */
			*timed_out = 1;
			kill_and_reap(pid, term_ms);
			break;
		}
		/*
		 * A full buffer is not the end of the child. Leaving here at
		 * "full" used to hand straight to a blocking waitpid() while the
		 * child, still talking (omcicli printing a MIB larger than the
		 * buffer), waited on something that never came. Keep reading and
		 * throw the rest away, under the same deadline.
		 */
		if (got + 1 < cap)
			n = syscall3(__NR_read, fd, (long)(buf + got), cap - got - 1);
		else
			n = syscall3(__NR_read, fd, (long)sink, sizeof(sink));
		if (n <= 0)
			break;		/* EOF: the child is done, not stuck */
		if (got + 1 < cap)
			got += (unsigned long)n;
	}
	buf[got] = 0;
	return (long)got;
}

/*
 * Run a command and capture its output, bounded by timeout_ms from its start
 * to the end of its output, and by REAP_MS for its exit after that.
 *
 * A pipe, not a temporary file. The file version needed a writable directory,
 * and the one it used (/var/exp) was created by the dev-time helper script but
 * by nothing in the firmware image — so on a flashed stick every diag-derived
 * metric silently vanished while the /proc ones kept working. A pipe removes
 * the dependency: nothing to create, nothing left behind, and no fixed path
 * for two instances to collide on.
 *
 * term_ms is for a script that has something to undo when it is stopped: it
 * runs in a process group of its own, and at the bound the group is asked to
 * end and given term_ms before the kill (kill_and_reap). That adds term_ms to
 * the bound. 0, which is what run_to_buf_ex passes, kills the child alone and
 * at once. Not for a script that leaves a job running (the flash starter, a
 * service restart): the job is in the group too.
 */
static long run_to_buf_term(const char *path, char *const argv[],
			    char *buf, unsigned long cap, long *exitcode,
			    int timeout_ms, long term_ms)
{
	int fds[2];
	long pid;
	long status = 0;
	long got;
	int timed_out;

	/* Before the fork: what was written so far leaves now, and the child
	 * does not start with a copy of it. */
	out_flush();
	if (exitcode)
		*exitcode = -1;
	if (syscall3(__NR_pipe2, (long)fds, 0, 0) < 0)
		return -1;

	pid = syscall3(__NR_fork, 0, 0, 0);
	if (pid < 0) {
		syscall3(__NR_close, fds[0], 0, 0);
		syscall3(__NR_close, fds[1], 0, 0);
		return -1;
	}

	if (pid == 0) {
		if (term_ms > 0)
			syscall3(__NR_setpgid, 0, 0, 0);
		syscall3(__NR_close, fds[0], 0, 0);
		syscall3(__NR_dup2, fds[1], 1, 0);	/* stdout */
		syscall3(__NR_dup2, fds[1], 2, 0);	/* stderr, same place */
		if (fds[1] > 2)
			syscall3(__NR_close, fds[1], 0, 0);
		close_inherited();
		sig_default(SIGPIPE);
		syscall3(__NR_execve, (long)path, (long)argv, 0);
		syscall3(__NR_exit, 127, 0, 0);	/* exec failed */
	}

	/* The parent's copy of the write end must go, or the read below never
	 * sees EOF: the pipe stays open as long as any descriptor to it does. */
	syscall3(__NR_close, fds[1], 0, 0);

	/* Drain BEFORE waiting. The other order deadlocks the moment a child
	 * outgrows the pipe buffer: it blocks in write() while we block in
	 * waitpid(). diag's output is a few hundred bytes against 64 KB, so it
	 * would not bite today — which is exactly how it would survive to bite
	 * someone later. */
	got = drain_bounded(fds[0], pid, buf, cap, timeout_ms, &timed_out, term_ms);

	syscall3(__NR_close, fds[0], 0, 0);
	if (!timed_out) {
		if (reap_bounded(pid, REAP_MS, &status, term_ms)) {
			if (exitcode)
				*exitcode = wait_exitcode(status);
			return got;
		}
		timed_out = 1;	/* closed its output and never exited */
	}
	/* Already stopped by kill_and_reap(). -2 is a distinguishable
	 * sentinel: the caller must not read a timeout as "ran and said
	 * nothing" (byte count 0) or as any ordinary exit code. */
	if (exitcode)
		*exitcode = -2;
	return -2;
}

static long run_to_buf_ex(const char *path, char *const argv[],
			  char *buf, unsigned long cap, long *exitcode,
			  int timeout_ms)
{
	return run_to_buf_term(path, argv, buf, cap, exitcode, timeout_ms, 0);
}

/*
 * The common case: the caller wants the output and does not care why the child
 * stopped. Anything acting on "did it work" must use the _ex form -- a child
 * that never exec'd exits 127 having written nothing, which is indistinguishable
 * from success by byte count alone.
 */
__attribute__((unused)) static long run_to_buf(const char *path, char *const argv[],
					       char *buf, unsigned long cap,
					       int timeout_ms)
{
	return run_to_buf_ex(path, argv, buf, cap, 0, timeout_ms);
}

/*
 * Run one program and feed it a script on stdin, collecting stdout+stderr.
 *
 * This exists because /bin/diag costs ~32 ms per invocation on this CPU almost
 * entirely in its own startup — it links librtk, libmib and libomci_api, and
 * relocating those dwarfs the work. Measured over 20 iterations: 32.5 ms for a
 * single transceiver read, 35.5 ms for `mib dump counter port all`, which emits
 * 5.9 KB and 92 counters. Against 4.0 ms for a bare fork+exec of /bin/true.
 *
 * diag also reads commands from stdin and echoes each one back after its
 * "RTK.0> " prompt, so a whole scrape fits in one invocation: 47.5 ms for eight
 * commands in one fork, against 259.5 ms for the same eight separately. That is
 * 5.5x, and it makes an extra metric cost its own work (1-3 ms) instead of
 * another process startup.
 */
__attribute__((unused)) static long run_script_to_buf(const char *path, char *const argv[],
			      const char *script, char *buf, unsigned long cap,
			      int timeout_ms)
{
	int in[2], out[2];
	long pid;
	long status = 0;
	long got;
	int timed_out;
	unsigned long wrote = 0, slen = 0;

	while (script[slen])
		slen++;

	out_flush();
	if (syscall3(__NR_pipe2, (long)in, 0, 0) < 0)
		return -1;
	if (syscall3(__NR_pipe2, (long)out, 0, 0) < 0) {
		syscall3(__NR_close, in[0], 0, 0);
		syscall3(__NR_close, in[1], 0, 0);
		return -1;
	}

	pid = syscall3(__NR_fork, 0, 0, 0);
	if (pid < 0) {
		syscall3(__NR_close, in[0], 0, 0);
		syscall3(__NR_close, in[1], 0, 0);
		syscall3(__NR_close, out[0], 0, 0);
		syscall3(__NR_close, out[1], 0, 0);
		return -1;
	}

	if (pid == 0) {
		syscall3(__NR_close, in[1], 0, 0);
		syscall3(__NR_close, out[0], 0, 0);
		syscall3(__NR_dup2, in[0], 0, 0);	/* stdin  */
		syscall3(__NR_dup2, out[1], 1, 0);	/* stdout */
		syscall3(__NR_dup2, out[1], 2, 0);	/* stderr, same place */
		if (in[0] > 2)
			syscall3(__NR_close, in[0], 0, 0);
		if (out[1] > 2)
			syscall3(__NR_close, out[1], 0, 0);
		close_inherited();
		sig_default(SIGPIPE);
		syscall3(__NR_execve, (long)path, (long)argv, 0);
		syscall3(__NR_exit, 127, 0, 0);		/* exec failed */
	}

	syscall3(__NR_close, in[0], 0, 0);
	syscall3(__NR_close, out[1], 0, 0);

	/* Write the whole script, THEN close stdin, before reading a byte. Safe
	 * only because the script is a few hundred bytes against a 64 KB pipe
	 * buffer, so it cannot block waiting for a reader. The child does not
	 * start printing until it has read a command anyway, but the ordering is
	 * what makes that irrelevant: get the input in, signal EOF, then drain.
	 * Without the close, diag waits for more commands and never exits. */
	while (wrote < slen) {
		long n = syscall3(__NR_write, in[1], (long)(script + wrote),
				  slen - wrote);

		if (n <= 0)
			break;
		wrote += (unsigned long)n;
	}
	syscall3(__NR_close, in[1], 0, 0);

	/* Drain before waiting, for the same reason run_to_buf_ex does: the
	 * other order deadlocks as soon as the child outgrows the pipe buffer.
	 * Here that is a live risk rather than a theoretical one — the mib
	 * counter dump alone is 5.9 KB. Bounded the same way: a script that
	 * hangs (a wedged omci_app, a `diag` left reading stdin) must not take
	 * the whole daemon down with it. */
	got = drain_bounded(out[0], pid, buf, cap, timeout_ms, &timed_out, 0);

	syscall3(__NR_close, out[0], 0, 0);
	if (!timed_out && !reap_bounded(pid, REAP_MS, &status, 0))
		timed_out = 1;
	return timed_out ? -2 : got;	/* -2: distinguishable from "ran, said nothing" */
}

#endif /* ODI_SYSCALL_H */
