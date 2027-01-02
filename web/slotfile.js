/*
 * One firmware partition cut out of a whole-flash file, the one "Download whole
 * flash" makes, and packed for the stick. Pure functions: no DOM, no requests.
 *
 * The file is the eight partitions of the flash in order, 8 MiB. A firmware
 * partition pair is a kernel (a uImage) and a root filesystem (a squashfs):
 * only those two are cut out, so the bootloader, its environment and the
 * config partition of the file never reach the stick.
 *
 * The checks here are for what the page says before anything is sent. The stick
 * repeats them before it erases (nv imgcheck, through fwu.sh).
 */

const FLASH_BYTES = 8388608;
const KERNEL_LEN = 0x14c000;
const ROOTFS_LEN = 0x274000;
const SLOT_AT = { 0: { kernel: 0x80000, rootfs: 0x1cc000 }, 1: { kernel: 0x440000, rootfs: 0x58c000 } };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(u) {
  let c = 0xffffffff;
  for (let i = 0; i < u.length; i++) c = CRC_TABLE[(c ^ u[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const be32 = (u, at) => new DataView(u.buffer, u.byteOffset, u.byteLength).getUint32(at);
const le32 = (u, at) => new DataView(u.buffer, u.byteOffset, u.byteLength).getUint32(at, true);
const le16 = (u, at) => new DataView(u.buffer, u.byteOffset, u.byteLength).getUint16(at, true);

/* Where the erased (all ff) tail of u begins. */
function usedLength(u) {
  let n = u.length;
  while (n && u[n - 1] === 0xff) n--;
  return n;
}

/* A kernel partition: the checks U-Boot bootm makes, plus the processor it is
   for, so that a file from some other kind of machine is not offered. */
function readKernel(u) {
  if (u.length < 64 || be32(u, 0) !== 0x27051956) return { why: 'no kernel header' };
  const head = u.slice(0, 64);
  head.fill(0, 4, 8);
  if (crc32(head) !== be32(u, 4)) return { why: 'the kernel header is damaged' };
  const size = be32(u, 12);
  if (!size || size > u.length - 64) return { why: 'the kernel header gives a size that does not fit' };
  if (crc32(u.subarray(64, 64 + size)) !== be32(u, 24)) return { why: 'the kernel is damaged (its checksum does not match)' };
  /* os 5 is Linux, arch 5 is MIPS. */
  if (u[28] !== 5 || u[29] !== 5) return { why: 'the kernel is not a MIPS Linux kernel: this file is from another board' };
  let end = 32;
  while (end < 64 && u[end] >= 0x20 && u[end] < 0x7f) end++;
  return { need: 64 + size, name: String.fromCharCode(...u.subarray(32, end)), built: be32(u, 8) };
}

/* A root filesystem partition: its superblock, as far as nv slotcheck reads
   it. The files inside are not read: a squashfs has no checksum over them. */
function readRootfs(u) {
  if (u.length < 96 || String.fromCharCode(...u.subarray(0, 4)) !== 'hsqs') return { why: 'no root filesystem' };
  const log = le16(u, 22);
  if (le16(u, 28) !== 4 || le16(u, 30) !== 0 || log < 12 || log > 20 || le32(u, 12) !== 2 ** log) {
    return { why: 'the root filesystem header is damaged' };
  }
  const used = le32(u, 40);
  if (le32(u, 44) || used < 96 || used > u.length) return { why: 'the root filesystem is larger than the partition' };
  return { need: used };
}

/*
 * What a partition of the file holds. `state` is 'ok', 'empty' (both parts
 * erased) or 'damaged' (with `why`). An 'ok' one carries the two members to
 * send: each part with its erased tail cut, and never shorter than what its
 * own header says it holds. Cutting only ff bytes loses nothing, since the
 * stick erases the partition, which leaves ff, before it writes.
 */
function inspectSlot(kernel, rootfs) {
  const kUsed = usedLength(kernel);
  const rUsed = usedLength(rootfs);
  if (!kUsed && !rUsed) return { state: 'empty' };
  const k = readKernel(kernel);
  if (k.why) return { state: 'damaged', why: k.why };
  const r = readRootfs(rootfs);
  if (r.why) return { state: 'damaged', why: r.why };
  return {
    state: 'ok',
    kernel: k.name,
    built: k.built,
    uImage: kernel.subarray(0, Math.max(kUsed, k.need)),
    rootfs: rootfs.subarray(0, Math.max(rUsed, r.need)),
  };
}

/* Why a file of this size is not a whole-flash file, or null. */
function flashSizeProblem(size) {
  return size === FLASH_BYTES ? null
    : `a whole-flash file is ${FLASH_BYTES} bytes, and this one is ${size}: not that file, or a download that was cut`;
}

/* Both partitions of a File or Blob of FLASH_BYTES. Only the two pairs are
   read from it. */
async function readFlashFile(file) {
  const part = async (at, len) => new Uint8Array(await file.slice(at, at + len).arrayBuffer());
  const out = {};
  for (const p of ['0', '1']) {
    out[p] = inspectSlot(await part(SLOT_AT[p].kernel, KERNEL_LEN), await part(SLOT_AT[p].rootfs, ROOTFS_LEN));
  }
  return out;
}

/* The kernel of the image tarball u: what its uImage member says of itself,
   or why it cannot be read. */
function tarKernel(u) {
  for (let at = 0; at + 512 <= u.length && u[at];) {
    const text = (off, len) => String.fromCharCode(...u.subarray(at + off, at + off + len)).split('\0')[0];
    const size = parseInt(text(124, 12), 8);
    if (!(size >= 0)) break;
    if (text(0, 100) === 'uImage') return readKernel(u.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return { why: 'no kernel' };
}

/* A ustar archive of regular files, which the tar of the stick reads. */
function buildTar(members) {
  const blocks = (n) => Math.ceil(n / 512) * 512;
  const out = new Uint8Array(members.reduce((s, m) => s + 512 + blocks(m.data.length), 1024));
  let at = 0;
  for (const { name, data } of members) {
    const h = out.subarray(at, at + 512);
    const put = (off, s) => { for (let i = 0; i < s.length; i++) h[off + i] = s.charCodeAt(i); };
    const oct = (off, len, v) => put(off, v.toString(8).padStart(len - 1, '0'));
    put(0, name);
    oct(100, 8, 0o644);
    oct(108, 8, 0);
    oct(116, 8, 0);
    oct(124, 12, data.length);
    oct(136, 12, 0);
    put(156, '0');
    put(257, 'ustar');
    put(263, '00');
    /* The sum of the header, with its own field taken as spaces. */
    h.fill(32, 148, 156);
    oct(148, 7, h.reduce((s, b) => s + b, 0));
    h[154] = 0;
    out.set(data, at + 512);
    at += 512 + blocks(data.length);
  }
  return out;
}

export { FLASH_BYTES, KERNEL_LEN, ROOTFS_LEN, SLOT_AT, crc32, inspectSlot, flashSizeProblem, readFlashFile, buildTar, tarKernel };
