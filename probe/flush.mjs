import fs from "node:fs"
import os from "node:os"
import path from "node:path"
const root = fs.mkdtempSync(path.join(os.tmpdir(), "flush-"))
const c = fs.constants
console.log("constants", { O_DIRECTORY: c.O_DIRECTORY, O_NOFOLLOW: c.O_NOFOLLOW, node: process.version, os: os.release() })
const attempt = (name, f) => { try { console.log(name, "ok", f() ?? "") } catch (e) { console.log(name, e.code, e.message) } }
const claims = path.join(root, "claims")
fs.mkdirSync(claims, { mode: 0o700 })
const s = fs.lstatSync(claims); console.log("claims dir mode", (s.mode % 0o1000).toString(8), "dev/ino", s.dev, s.ino)
const f = path.join(root, "f"); fs.writeFileSync(f, "x", { mode: 0o600 }); console.log("file mode", (fs.statSync(f).mode % 0o1000).toString(8))
for (const [name, flags] of [["read only", c.O_RDONLY], ["read write", c.O_RDWR], ["write only", c.O_WRONLY]]) {
  let fd
  attempt(name + " open", () => { fd = fs.openSync(root, flags) })
  if (fd === undefined) continue
  attempt(name + " fstat", () => { const r = fs.fstatSync(fd); const l = fs.lstatSync(root); return JSON.stringify([r.isDirectory(), r.dev === l.dev, r.ino === l.ino]) })
  attempt(name + " fsync", () => fs.fsyncSync(fd))
  attempt(name + " fdatasync", () => fs.fdatasyncSync(fd))
  attempt(name + " rename inside while held", () => { fs.writeFileSync(path.join(root, "t"), "y"); fs.renameSync(path.join(root, "t"), f) })
  attempt(name + " fsync again", () => fs.fsyncSync(fd))
  attempt(name + " child process sees it", () => { fs.writeFileSync(path.join(root, "g"), "1"); fs.rmSync(path.join(root, "g")) })
  attempt(name + " rename the folder while held", () => { fs.renameSync(root, root + "m"); fs.renameSync(root + "m", root) })
  fs.closeSync(fd)
}
