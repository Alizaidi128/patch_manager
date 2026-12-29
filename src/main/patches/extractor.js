const AdmZip = require('adm-zip')
const path   = require('path')
const fs     = require('fs')
const os     = require('os')
const { isNetworkPath, retrySync } = require('../utils/netio')

function applyTimestamp(filePath, rawTime) {
  try {
    if (!rawTime) return
    const mtime = rawTime instanceof Date ? rawTime : new Date(rawTime)
    if (isNaN(mtime.getTime()) || mtime.getFullYear() < 1980) return
    fs.utimesSync(filePath, mtime, mtime)
  } catch {}
}

async function extractZip(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  const zip = new AdmZip(archivePath)
  zip.extractAllTo(destDir, true)
  for (const entry of zip.getEntries()) {
    if (!entry.isDirectory) {
      const filePath = path.join(destDir, entry.entryName)
      if (fs.existsSync(filePath)) applyTimestamp(filePath, entry.header.time)
    }
  }
  return destDir
}

async function extractRar(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  try {
    const { createExtractorFromFile } = require('node-unrar-js')
    const extractor = await createExtractorFromFile({ filepath: archivePath, targetPath: destDir })
    const { files } = extractor.extract()
    for (const f of files) {
      if (f.fileHeader && !f.fileHeader.flags?.directory) {
        const filePath = path.join(destDir, f.fileHeader.name)
        if (fs.existsSync(filePath)) applyTimestamp(filePath, f.fileHeader.time)
      }
    }
    return destDir
  } catch (e) {
    throw new Error(`RAR extraction failed: ${e.message}. Ensure node-unrar-js is installed.`)
  }
}

function extractTo(archivePath, destDir) {
  const ext = path.extname(archivePath).toLowerCase()
  if (ext === '.zip') return extractZip(archivePath, destDir)
  if (ext === '.rar') return extractRar(archivePath, destDir)
  throw new Error(`Unsupported archive format: ${ext}`)
}

// Copy a directory tree onto a network share, retrying each file and keeping its timestamp
// (deploy status checks compare file mtimes).
function copyTreeToShare(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src  = path.join(srcDir, entry.name)
    const dest = path.join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyTreeToShare(src, dest)
      continue
    }
    retrySync(() => {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(src, dest)
      const st = fs.statSync(src)
      try { fs.utimesSync(dest, st.atime, st.mtime) } catch {}
    })
  }
}

async function extract(archivePath, destDir) {
  if (!isNetworkPath(destDir)) return extractTo(archivePath, destDir)

  // Extracting directly onto an SMB share fails intermittently (ENOENT on chmod/utimes, ENETUNREACH)
  // and is slow, so unpack on local disk and copy the result across.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-extract-'))
  try {
    await extractTo(archivePath, staging)
    copyTreeToShare(staging, destDir)
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch {}
  }
  return destDir
}

module.exports = { extract, extractZip, extractRar }
