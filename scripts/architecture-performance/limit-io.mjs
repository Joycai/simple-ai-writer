// Synthetic bandwidth pressure in the disposable crate only. Pace by
// uncompressed bytes actually read/copied, rather than the number of files.
export function limitIO(read, write) {
  function inject(path, needle, replacement) {
    const source = read(path);
    if (source.split(needle).length !== 2) throw new Error("Review throttle injection: " + path);
    write(path, source.replace(needle, () => replacement));
  }

  inject("src/lorehash.rs", "hasher.update(rel.as_bytes());",
    "crate::pace_io(bytes.len() as u64); hasher.update(rel.as_bytes());");
  for (const args of ["&mut f, zip", "&mut entry, &mut out"]) {
    const call = `std::io::copy(${args}).map_err(|e| e.to_string())?`;
    inject("src/transfer.rs", call + ";", "crate::pace_io(" + call + ");");
  }
  // The probe serializes these commands. A partial block carries over to
  // the next round. Sleep at each 64 KiB boundary (2,000 KiB/s plus real I/O).
  write("src/main.rs", read("src/main.rs") + `
fn pace_io(bytes: u64) {
    use std::sync::atomic::{AtomicU64, Ordering};
    static TOTAL: AtomicU64 = AtomicU64::new(0);
    let before = TOTAL.fetch_add(bytes, Ordering::Relaxed);
    let blocks = (before + bytes) / 65536 - before / 65536;
    if blocks > 0 {
        std::thread::sleep(std::time::Duration::from_millis(32 * blocks));
    }
}
`);
}
