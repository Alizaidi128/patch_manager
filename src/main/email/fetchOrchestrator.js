const path = require('path')
const fs   = require('fs')
const { getDb }                        = require('../db/schema')
const { createPatch, createPatchFile, deletePatch } = require('../db/queries')
const { isTransientIoError }           = require('../utils/netio')
const { getEmails, saveAttachment }    = require('./outlookBridge')
const { classifyAttachment }           = require('./classifier')
const { extractDeploymentPaths, extractFilePathMap, extractKeywordFolderRules, folderForFile, extractBodyXml, extractBodyProps } = require('./pathParser')
const { createPatchFolder }            = require('../patches/organizer')
const { extract }                      = require('../patches/extractor')
const log                              = require('../utils/logger')
const { logDeployment }                = log

// ---- Known fixed deploy paths -----------------------------------------------
// Files that always go to the same location regardless of email body content.
// relPath is relative to the app's base path (smb_path / app_root_path).
// isDir=true  → store the directory path (the filename stays as-is in that dir)
// isDir=false → store a full file path (target filename may differ from attachment name)
const KNOWN_PATH_RULES = [
  // web.xml always lives at WEB-INF/web.xml
  // Also matches web.xml.txt — senders sometimes add .txt to bypass email filters
  {
    test:    n => /^web\.xml(\.\w+)?$/i.test(path.basename(n)),
    relPath: path.join('WEB-INF', 'web.xml'),
    isDir:   false,
  },
  // log4j / log4j2 — point to the WEB-INF/classes directory; the correct file
  // (log4j.properties vs log4j2.properties) is detected from snippet content at merge time
  {
    test:    n => /log4j2?/i.test(n),
    relPath: path.join('WEB-INF', 'classes'),
    isDir:   true,
  },
  // Label bundle files → the whole rb/ directory (all 3 locale variants get the same entries)
  {
    test:    n => n.toLowerCase().includes('label'),
    relPath: path.join('WEB-INF', 'classes', 'geninslib', 'rb'),
    isDir:   true,
  },
]

// File extensions that are known binary formats — skip UTF-8 SQL scan for these
const BINARY_EXTS = new Set(['.doc','.docx','.xls','.xlsx','.pdf','.ppt','.pptx','.zip','.rar','.war','.jar','.class'])

// Pure SQL file extensions — include raw content without reformatting.
// .txt files may mix prose with SQL so they go through extractBodyScript instead.
const PURE_SQL_EXTS = new Set(['.sql','.ddl','.dml','.sh','.bat','.ps1'])

// For SFTP apps files are deployed locally (local_src_path), not to the remote server path.
function appLocalBase(app) {
  return app.deployment_mode === 'sftp'
    ? (app.local_src_path || app.app_root_path || '')
    : (app.smb_path || app.app_root_path || '')
}

function knownDeployPath(filename, app) {
  const appBase = appLocalBase(app)
  for (const rule of KNOWN_PATH_RULES) {
    if (rule.test(filename)) {
      return appBase ? path.join(appBase, rule.relPath) : rule.relPath
    }
  }
  return null
}

// Build an absolute deploy path: concatenate app base with a detected relative path.
// If the path already looks absolute (drive letter or UNC), use it unchanged.
function buildDeployPath(detected, app) {
  if (!detected) return null
  if (path.isAbsolute(detected) || detected.startsWith('\\\\') || detected.startsWith('//')) return detected
  const appBase = appLocalBase(app)
  return appBase ? path.join(appBase, detected) : detected
}

// SQL keyword pattern — used to detect scripts in email body and text attachments
// CALL requires CALL word( to avoid matching plain English "Call existing member..."
const SQL_KW = /\b(?:DROP|CREATE|ALTER|INSERT|UPDATE|DELETE|MERGE|TRUNCATE|SELECT\s+\*|BEGIN|COMMIT|ROLLBACK|GRANT|REVOKE|EXECUTE|DECLARE|CALL(?=\s+\w+\s*\())\b/i

// Strip quoted reply content from email body so we only extract SQL from the LATEST email,
// not from older messages in the thread that appear as quoted text.
function stripEmailQuotes(body) {
  if (!body) return body
  const patterns = [
    /\r?\n\r?\n[ \t]*From[ \t]*:[ \t]/i,                   // blank line + "From:" (full body)
    /\r?\n[ \t]*From[ \t]*:[^\n]+\r?\n[ \t]*Sent[ \t]*:/i, // "From:\nSent:" pair (PS collapses blanks)
    /\r?\n[ \t]*-{4,}[ \t]*Original Message[ \t]*-{4,}/i,  // -----Original Message-----
    /\r?\n[ \t]*_{4,}/i,                                    // ____ divider (Outlook mobile)
  ]
  let cutAt = body.length
  for (const p of patterns) {
    const m = body.search(p)
    if (m !== -1 && m < cutAt) cutAt = m
  }
  return body.slice(0, cutAt)
}

// Secondary SQL keywords that confirm a statement is real SQL, not just an English sentence.
// e.g. "Update properties..." has no SET/FROM/INTO → not SQL.
// "UPDATE tablename SET col = 1" has SET → real SQL.
// ON removed — too common in English ("stuck on", "depends on"); JOIN/DELETE/UPDATE already cover SQL's ON clauses
const SQL_STRUCT = /\b(?:SET|FROM|INTO|VALUES|WHERE|JOIN|INNER|LEFT|RIGHT|OUTER|UNION|GROUP\s+BY|ORDER\s+BY|HAVING)\b/i

function extractBodyScript(rawBody) {
  if (!rawBody || !SQL_KW.test(rawBody)) return null

  // Lines that start SQL statements.
  // EXECUTE requires IMMEDIATE or a procedure-call pattern to avoid matching English "Execute the attached..."
  const SQL_START = /^[ \t]*(DROP|CREATE|ALTER|INSERT|UPDATE|DELETE|MERGE|TRUNCATE|SELECT\s+\*|BEGIN|COMMIT|ROLLBACK|GRANT|REVOKE|EXECUTE(?=\s+(?:IMMEDIATE\b|\w[\w$.]*\s*\())|DECLARE|CALL(?=\s+\w+\s*\())\b/i
  // Lines that clearly belong to email/signature/log — not SQL
  const NON_SQL = /^[ \t]*(?:(?:From|Sent|To|Cc|Subject|Date)[ \t]*:|(?:Regards|Thanks|Sincerely|Cheers|Best|Dear|Kindly)\b|\[(?:DEBUG|ERROR|INFO|WARN|TRACE)\]|at\s+[\w$.]+|[\w.]+(?:Exception|Error)\s*:|-----)/i

  const lines  = rawBody.split(/\r?\n/)
  const stmts  = []
  let current  = []
  let depth    = 0
  let inStmt   = false

  const flush = () => {
    if (current.length > 0) {
      const s = current.join('\n').trim()
      // Accept as SQL only if it ends with ; OR contains structural SQL keywords (SET/FROM/INTO/VALUES/WHERE/...).
      // "current.length > 1" removed — multi-line email prose fools that heuristic just as easily.
      // Semicolons and SQL structure are the real signals; line count is not.
      if (s && SQL_KW.test(s) && (s.endsWith(';') || SQL_STRUCT.test(s))) {
        stmts.push(s)
      }
    }
    current = []; inStmt = false; depth = 0
  }

  for (const raw of lines) {
    const trimmed = raw.trim()

    if (!inStmt) {
      if (SQL_START.test(trimmed)) {
        inStmt = true
        current = [trimmed]
        depth = Math.max(0, (trimmed.match(/\(/g) || []).length - (trimmed.match(/\)/g) || []).length)
        if (trimmed.endsWith(';') && depth === 0) flush()
      }
    } else {
      // Non-SQL marker at depth 0 ends the current statement
      if (depth === 0 && trimmed && NON_SQL.test(trimmed)) {
        flush()
        if (SQL_START.test(trimmed)) {
          inStmt = true; current = [trimmed]
          depth = Math.max(0, (trimmed.match(/\(/g) || []).length - (trimmed.match(/\)/g) || []).length)
          if (trimmed.endsWith(';') && depth === 0) flush()
        }
        continue
      }

      // Another SQL keyword at depth 0 also ends the current statement
      if (depth === 0 && trimmed && SQL_START.test(trimmed) && current.length > 0) {
        flush()
        inStmt = true; current = [trimmed]
        depth = Math.max(0, (trimmed.match(/\(/g) || []).length - (trimmed.match(/\)/g) || []).length)
        if (trimmed.endsWith(';') && depth === 0) flush()
        continue
      }

      current.push(trimmed)
      depth = Math.max(0, depth + (trimmed.match(/\(/g) || []).length - (trimmed.match(/\)/g) || []).length)
      if (trimmed.endsWith(';') && depth === 0) flush()
    }
  }

  flush()
  return stmts.length ? stmts.map(formatStatement).join('\n') : null
}

function hasSqlContent(text) {
  return SQL_KW.test(text || '')
}

// Collapse a multi-line SQL statement to a single line and ensure trailing ;
function formatStatement(stmt) {
  let s = stmt.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (s && !s.endsWith(';')) s += ';'
  return s
}

function extractTicketRef(subject) {
  const m = (subject || '').match(/\b([A-Z]{1,5}-\d+)\b/)
  return m ? m[1] : null
}

function regenerateCompiledScript(patchId, localFolder, email, db) {
  if (!localFolder || !fs.existsSync(localFolder)) return
  const compiledPath = path.join(localFolder, 'compiled_scripts.txt')

  // Delete old file and its DB record so we rewrite fresh
  try { fs.unlinkSync(compiledPath) } catch {}
  db.prepare(
    "DELETE FROM patch_files WHERE patch_id = ? AND original_filename = 'compiled_scripts.txt'"
  ).run(patchId)

  const scriptFiles = []

  // Re-extract from email body — strip quoted replies first
  const bodyScript = extractBodyScript(stripEmailQuotes(email.body || ''))
  if (bodyScript) scriptFiles.push({ filename: '(email body)', content: bodyScript })

  // Re-read existing SQL attachments already saved to disk
  const saved = db.prepare(
    "SELECT * FROM patch_files WHERE patch_id = ? AND file_type = 'db_script' AND original_filename != 'compiled_scripts.txt'"
  ).all(patchId)
  for (const pf of saved) {
    if (!pf.local_path) continue
    try {
      const content = fs.readFileSync(pf.local_path, 'utf8')
      if (hasSqlContent(content)) scriptFiles.push({ filename: pf.original_filename, content })
    } catch {}
  }

  if (!scriptFiles.length) return

  const header = `-- Compiled SQL Scripts\n-- Sources: ${scriptFiles.map(s => s.filename).join(', ')}\n-- Generated: ${new Date().toISOString()}\n\n`
  const sections = scriptFiles.map(sc => `-- ====== ${sc.filename} ======\n${sc.content}\n`)
  fs.writeFileSync(compiledPath, header + sections.join('\n'), 'utf8')
  createPatchFile({
    patch_id: patchId, original_filename: 'compiled_scripts.txt',
    local_path: compiledPath, file_type: 'db_script',
    deploy_status: 'skipped', merge_status: null, deploy_target_path: null
  })
}

function walkDir(dir, acc = []) {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walkDir(full, acc)
      else acc.push(full)
    }
  } catch {}
  return acc
}

function needsPath(fileType) {
  return fileType === 'jsp' || fileType === 'js_file' || fileType === 'xml_merge' || fileType === 'props_merge'
}

async function fetchForApp(app, sinceDate, toDate) {
  const db = getDb()
  let fetched    = 0
  let duplicates = 0
  let scanned    = 0
  const missingPaths = []
  const failed       = []

  // If patch_path is a UNC share, authenticate it before creating any folders
  if (app.patch_path && app.patch_path.startsWith('\\\\') && app.server_user && app.server_password) {
    const { spawnSync } = require('child_process')
    spawnSync('net', ['use', app.patch_path, `/user:${app.server_user}`, app.server_password], { stdio: 'pipe', timeout: 20000 })
  }

  let emails
  try {
    emails = await getEmails(app.outlook_folder_path, sinceDate, toDate)
  } catch (e) {
    throw e
  }

  log.info(`[fetch:${app.name}] PS returned ${emails.length} email(s) for ${sinceDate}→${toDate}`)

  // Process in chronological order so folder sequence numbers match arrival order
  emails.sort((a, b) => (a.receivedTime || '').localeCompare(b.receivedTime || ''))

  for (const email of emails) {
    scanned++
    const subj = email.subject || '(no subject)'
    log.info(`[fetch:${app.name}] Processing: "${subj}" received=${email.receivedTime}`)

    // Skip already-processed emails, but regenerate compiled_scripts.txt with latest logic
    if (email.entryId) {
      const dup = db.prepare(
        'SELECT id, local_folder FROM patches WHERE app_id = ? AND email_entry_id = ?'
      ).get(app.id, email.entryId)
      if (dup) {
        log.info(`[fetch:${app.name}] SKIP duplicate entryId — patchId=${dup.id}`)
        try {
          regenerateCompiledScript(dup.id, dup.local_folder, email, db)
        } catch (e) {
          // Rewriting the script on an unreachable share must not abort the rest of the fetch
          log.warn(`[fetch:${app.name}] Could not regenerate compiled script for patchId=${dup.id}: ${e.message}`)
        }
        duplicates++
        continue
      }
    }

    const atts = email.attachments || []
    log.info(`[fetch:${app.name}] Attachments (${atts.length}): ${atts.map(a => a.filename).join(', ') || '(none)'}`)

    if (!atts.length) {
      log.info(`[fetch:${app.name}] SKIP no attachments`)
      continue
    }

    // Pre-classify to skip emails that only have images / no actionable files
    const classified = atts
      .filter(a => a.filename)
      .map(a => ({ ...a, fileType: classifyAttachment(a.filename) }))
      .filter(a => a.fileType !== 'image')  // ignore images entirely

    log.info(`[fetch:${app.name}] Classified (non-image): ${classified.map(a => `${a.filename}=${a.fileType}`).join(', ') || '(none)'}`)

    if (!classified.length) {
      log.info(`[fetch:${app.name}] SKIP all attachments are images`)
      continue
    }

    const ticketRef = extractTicketRef(email.subject)

    // Determine chronological rank among patches for this app on this date
    // so folder numbers match email arrival order regardless of fetch order
    const emailDateDay = (email.receivedTime || '').slice(0, 10)
    const rankRow = db.prepare(
      `SELECT COUNT(*) as cnt FROM patches WHERE app_id = ? AND substr(email_date, 1, 10) = ? AND email_date < ?`
    ).get(app.id, emailDateDay, email.receivedTime)
    const seqHint = (rankRow?.cnt || 0) + 1

    // Everything from here creates the patch and its files. If any step throws (typically a dropped
    // connection to the patch share) the half-imported patch is rolled back so this email is retried
    // on the next fetch, and the remaining emails are still processed.
    const missingBefore = missingPaths.length
    let patchId = null
    try {
      // Organize by Outlook folder name so patches from the same folder are grouped together
      // regardless of which app(s) they apply to.
      const outlookLeaf = (app.outlook_folder_path ? path.basename(app.outlook_folder_path) : '').trim() || app.name
      const localFolder = createPatchFolder(email.receivedTime, outlookLeaf, app.patch_path || null, seqHint)
      patchId           = createPatch({
        app_id:         app.id,
        email_entry_id: email.entryId || null,
        email_subject:  email.subject,
        email_sender:   email.sender,
        email_date:     email.receivedTime,
        email_folder:   app.outlook_folder_path,
        ticket_ref:     ticketRef,
        local_folder:   localFolder,
        status:         'staged',
        deployment_mode: app.deployment_mode
      })

      // { filename, savePath?, content? } — items to include in compiled_scripts.txt
      const scriptFiles = []

      // Check email body for SQL scripts — strip quoted replies first
      const bodyScript = extractBodyScript(stripEmailQuotes(email.body || ''))
      if (bodyScript) {
        scriptFiles.push({ filename: '(email body)', content: bodyScript })
      }

      // Per-file path map: { 'filename.ext' (lowercase) → folder/path string }
      // Used so each file gets its own folder when the body lists them separately,
      // e.g. "fn_gl_tb_invoicedtl.jsp in gnled folder. pgl_se_tax_mapping.jsp in param folder."
      const filePathMap  = extractFilePathMap(stripEmailQuotes(email.body || ''))
      const keywordRules = extractKeywordFolderRules(stripEmailQuotes(email.body || ''))
      const detectedPaths = extractDeploymentPaths(stripEmailQuotes(email.body || ''))

      for (const att of classified) {
        const { fileType } = att
        const savePath = path.join(localFolder, att.filename)

        // Save attachment from Outlook
        try {
          await saveAttachment(email.entryId, att.index, savePath)
        } catch (e) {
          // Skipping the file would leave a patch that is missing an attachment but looks complete.
          // saveAttachment already retried, so abort the email: it is rolled back and retried next fetch.
          throw new Error(`could not save attachment "${att.filename}": ${e.message}`)
        }

        // For text/script attachments: extract and format SQL statements
        if (fileType === 'db_script') {
          let rawContent = ''
          try { rawContent = fs.readFileSync(savePath, 'utf8') } catch {}
          const attExt = path.extname(att.filename.toLowerCase())
          if (PURE_SQL_EXTS.has(attExt)) {
            // Pure SQL file — include raw content as-is to preserve formatting and inline comments
            if (hasSqlContent(rawContent)) scriptFiles.push({ filename: att.filename, savePath })
          } else {
            // Plain text — extract SQL statements and reformat (strips email prose, signatures, etc.)
            const extracted = extractBodyScript(rawContent)
            if (extracted) {
              scriptFiles.push({ filename: att.filename, savePath, content: extracted })
            } else if (hasSqlContent(rawContent)) {
              scriptFiles.push({ filename: att.filename, savePath })
            }
          }
          // Register the original file as db_script (skipped) so View Script / Run DB Scripts
          // buttons appear. deploy_status:skipped prevents it from being treated as deployable.
          createPatchFile({
            patch_id: patchId, original_filename: att.filename,
            local_path: savePath, file_type: 'db_script',
            deploy_status: 'skipped', merge_status: null, deploy_target_path: null
          })
          continue
        }

        // Extract and inspect non-deployment archives (scripts, merge files, JSP inside a zip/rar)
        if (fileType === 'inspect_archive') {
          const baseName  = path.basename(att.filename, path.extname(att.filename))
          const extractDir = path.join(localFolder, `inspected_${baseName}`)
          try {
            await extract(savePath, extractDir)
          } catch (e) {
            // A network/share hiccup must not demote the archive to a skipped reference — that silently
            // loses every JSP/merge file inside it. Abort this email so it is retried on the next fetch.
            if (isTransientIoError(e)) throw e
            logDeployment({ patchId, appId: app.id, action: 'inspect_archive', status: 'failed', detail: `${att.filename}: ${e.message}` })
            createPatchFile({ patch_id: patchId, original_filename: att.filename, local_path: savePath, file_type: 'reference', deploy_status: 'skipped', merge_status: null, deploy_target_path: null })
            continue
          }

          const innerFiles = walkDir(extractDir)
          if (!innerFiles.length) {
            createPatchFile({ patch_id: patchId, original_filename: att.filename, local_path: savePath, file_type: 'reference', deploy_status: 'skipped', merge_status: null, deploy_target_path: null })
            continue
          }

          for (const innerPath of innerFiles) {
            const innerName = path.basename(innerPath)
            const innerType = classifyAttachment(innerName)
            if (innerType === 'image' || innerType === 'inspect_archive' || innerType === 'gias_patch') continue

            if (innerType === 'db_script') {
              let rawContent = ''
              try { rawContent = fs.readFileSync(innerPath, 'utf8') } catch {}
              const innerExt = path.extname(innerName.toLowerCase())
              if (PURE_SQL_EXTS.has(innerExt)) {
                if (hasSqlContent(rawContent)) {
                  scriptFiles.push({ filename: `${att.filename}/${innerName}`, savePath: innerPath })
                } else {
                  createPatchFile({ patch_id: patchId, original_filename: innerName, local_path: innerPath, file_type: 'db_script', deploy_status: 'skipped', merge_status: null, deploy_target_path: null })
                }
              } else {
                const extracted = extractBodyScript(rawContent)
                if (extracted) {
                  scriptFiles.push({ filename: `${att.filename}/${innerName}`, content: extracted })
                } else if (hasSqlContent(rawContent)) {
                  scriptFiles.push({ filename: `${att.filename}/${innerName}`, savePath: innerPath })
                } else {
                  createPatchFile({ patch_id: patchId, original_filename: innerName, local_path: innerPath, file_type: 'db_script', deploy_status: 'skipped', merge_status: null, deploy_target_path: null })
                }
              }
              continue
            }

            const mergeStatus  = (innerType === 'xml_merge' || innerType === 'props_merge') ? 'pending' : null
            const deployStatus = innerType === 'reference' ? 'skipped' : 'pending'

            // Use the file's relative path inside the archive as the deploy subpath.
            // e.g. archive contains di/imageview.jsp → relPath = "di\imageview.jsp" → full UNC path
            const relPathInArchive = path.relative(extractDir, innerPath)
            const archiveDir = path.dirname(relPathInArchive)
            const inSubfolder = archiveDir && archiveDir !== '.'

            let deployPath = knownDeployPath(innerName, app)
            let confidence = deployPath ? 'fixed' : null
            if (!deployPath && inSubfolder) {
              // Archive folder structure tells us exactly where this file belongs
              deployPath = buildDeployPath(relPathInArchive, app)
              confidence = 'high'
            }
            if (!deployPath) {
              const perFile = folderForFile(innerName, filePathMap, keywordRules)
              if (perFile) { deployPath = buildDeployPath(perFile, app); confidence = 'high' }
            }
            if (!deployPath && detectedPaths.length > 0) {
              deployPath = buildDeployPath(detectedPaths[0].path, app)
              confidence = detectedPaths[0].confidence
            }

                log.info(`[fetch:${app.name}] Archive file "${innerName}" (${innerType}) deployPath="${deployPath || '(none)'}" confidence=${confidence || 'none'}`)
            const patchFileId = createPatchFile({
              patch_id: patchId, original_filename: innerName, local_path: innerPath,
              file_type: innerType, deploy_status: deployStatus,
              merge_status: mergeStatus, deploy_target_path: deployPath
            })

            // Universal SQL scan for non-db_script inner files (db_script handled above with continue)
            // Skip JSP/JS files — they're deployable code, not SQL scripts, even if they contain SQL-like statements.
            if (innerType !== 'jsp' && innerType !== 'js_file' && !BINARY_EXTS.has(path.extname(innerName.toLowerCase()))) {
              let rawContent = ''
              try { rawContent = fs.readFileSync(innerPath, 'utf8') } catch {}
              if (rawContent && hasSqlContent(rawContent)) {
                scriptFiles.push({ filename: `${att.filename}/${innerName}`, savePath: innerPath })
              }
            }

            if (needsPath(innerType) && (!deployPath || confidence === 'low')) {
              log.warn(`[fetch:${app.name}] Missing/low-confidence path for "${innerName}" — queuing path dialog`)
              const isMerge = innerType === 'xml_merge' || innerType === 'props_merge'
              let fileContent = null
              if (isMerge && innerPath && fs.existsSync(innerPath)) {
                try { fileContent = fs.readFileSync(innerPath, 'utf8').slice(0, 1200).trim() } catch {}
              }
              missingPaths.push({ patchFileId, patchId, appId: app.id, appName: app.name, appRootPath: app.smb_path || app.app_root_path || '', filename: innerName, fileType: innerType, ticketRef, emailSubject: email.subject, emailBody: (email.body || '').slice(0, 800).trim(), fileContent, detectedPath: deployPath, confidence })
            }
          }
          continue
        }

        // Extract GIAS archives
        if (fileType === 'gias_patch') {
          // Name the extraction folder after the archive (e.g. GIAS_Reserved_Folders)
          const archiveBase = path.basename(att.filename, path.extname(att.filename))
          const extractDir  = path.join(localFolder, archiveBase)
          try {
            await extract(savePath, extractDir)
            logDeployment({
              patchId, appId: app.id, action: 'extract',
              status: 'success', detail: `Extracted ${att.filename} → ${extractDir}`
            })
          } catch (e) {
            logDeployment({
              patchId, appId: app.id, action: 'extract',
              status: 'failed', detail: `${att.filename}: ${e.message}`
            })
          }
          createPatchFile({
            patch_id: patchId, original_filename: att.filename, local_path: savePath,
            file_type: fileType, deploy_status: 'pending', merge_status: null,
            deploy_target_path: null
          })
          continue
        }

        // 1. Check known fixed-path rules (log4j2, labels, etc.) — highest priority
        let deployPath = knownDeployPath(att.filename, app)
        let confidence = deployPath ? 'fixed' : null

        // 2. Per-file path from body (e.g. "filename.jsp in gnled folder") — file-specific, beats global
        if (!deployPath) {
          const perFile = folderForFile(att.filename, filePathMap, keywordRules)
          if (perFile) {
            deployPath = buildDeployPath(perFile, app)
            confidence = 'high'
          }
        }

        // 3. Fall back to global email body path detection (first detected path, applied to all)
        if (!deployPath && detectedPaths.length > 0) {
          deployPath = buildDeployPath(detectedPaths[0].path, app)
          confidence = detectedPaths[0].confidence
        }

        const deployStatus = fileType === 'reference' ? 'skipped' : 'pending'
        const mergeStatus  = (fileType === 'xml_merge' || fileType === 'props_merge') ? 'pending' : null

        log.info(`[fetch:${app.name}] File "${att.filename}" (${fileType}) deployPath="${deployPath || '(none)'}" confidence=${confidence || 'none'}`)
        const patchFileId = createPatchFile({
          patch_id:           patchId,
          original_filename:  att.filename,
          local_path:         savePath,
          file_type:          fileType,
          deploy_target_path: deployPath,
          merge_status:       mergeStatus,
          deploy_status:      deployStatus
        })

        // Universal SQL scan: any text-readable file may contain SQL, regardless of its classified type.
        // db_script files are already handled above (they continue before reaching here).
        // Skip JSP/JS files — they're deployable code, not SQL scripts, even if they contain SQL-like statements.
        if (fileType !== 'jsp' && fileType !== 'js_file' && !BINARY_EXTS.has(path.extname(att.filename.toLowerCase()))) {
          let rawContent = ''
          try { rawContent = fs.readFileSync(savePath, 'utf8') } catch {}
          if (rawContent && hasSqlContent(rawContent)) {
            scriptFiles.push({ filename: att.filename, savePath })
          }
        }

        if (needsPath(fileType) && (!deployPath || confidence === 'low')) {
          log.warn(`[fetch:${app.name}] Missing/low-confidence path for "${att.filename}" — queuing path dialog`)
          const isMerge = fileType === 'xml_merge' || fileType === 'props_merge'
          let fileContent = null
          if (isMerge && savePath && fs.existsSync(savePath)) {
            try { fileContent = fs.readFileSync(savePath, 'utf8').slice(0, 1200).trim() } catch {}
          }
          missingPaths.push({
            patchFileId, patchId, appId: app.id, appName: app.name,
            appRootPath: app.smb_path || app.app_root_path || '',
            filename: att.filename, fileType, ticketRef,
            emailSubject: email.subject,
            emailBody:    (email.body || '').slice(0, 800).trim(),
            fileContent,
            detectedPath: deployPath, confidence
          })
        }
      }

      // Compile all SQL sources (body + attachments) into compiled_scripts.txt
      if (scriptFiles.length > 0) {
        const compiledPath = path.join(localFolder, 'compiled_scripts.txt')
        const header = `-- Compiled SQL Scripts\n-- Sources: ${scriptFiles.map(s => s.filename).join(', ')}\n-- Generated: ${new Date().toISOString()}\n\n`
        const sections = scriptFiles.map(sc => {
          const content = sc.content !== undefined
            ? sc.content
            : (() => { try { return fs.readFileSync(sc.savePath, 'utf8') } catch { return '(could not read file)' } })()
          return `-- ====== ${sc.filename} ======\n${content}\n`
        })
        fs.writeFileSync(compiledPath, header + sections.join('\n'), 'utf8')
        createPatchFile({
          patch_id: patchId, original_filename: 'compiled_scripts.txt',
          local_path: compiledPath, file_type: 'db_script',
          deploy_status: 'skipped', merge_status: null, deploy_target_path: null
        })
      }

      // Extract <servlet>/<servlet-mapping> blocks from email body → virtual web.xml merge file
      const bodyXml = extractBodyXml(stripEmailQuotes(email.body || ''))
      if (bodyXml) {
        const xmlFilePath = path.join(localFolder, 'body_webxml_entries.txt')
        fs.writeFileSync(xmlFilePath, bodyXml, 'utf8')
        const webXmlDeployPath = buildDeployPath(path.join('WEB-INF', 'web.xml'), app)
        createPatchFile({
          patch_id: patchId, original_filename: 'body_webxml_entries.txt',
          local_path: xmlFilePath, file_type: 'xml_merge',
          deploy_status: 'pending', merge_status: 'pending',
          deploy_target_path: webXmlDeployPath
        })
        log.info(`[fetch:${app.name}] Extracted web.xml entries from email body → ${xmlFilePath}`)
      }

      // Extract label key=value lines from email body → virtual props_merge file
      const bodyProps = extractBodyProps(stripEmailQuotes(email.body || ''))
      if (bodyProps) {
        const propsFilePath = path.join(localFolder, 'body_label_entries.properties')
        fs.writeFileSync(propsFilePath, bodyProps, 'utf8')
        const labelsDeployPath = buildDeployPath(path.join('WEB-INF', 'classes', 'geninslib', 'rb'), app)
        createPatchFile({
          patch_id: patchId, original_filename: 'body_label_entries.properties',
          local_path: propsFilePath, file_type: 'props_merge',
          deploy_status: 'pending', merge_status: 'pending',
          deploy_target_path: labelsDeployPath
        })
        log.info(`[fetch:${app.name}] Extracted label entries from email body → ${propsFilePath}`)
      }

      fetched++
    } catch (e) {
      log.error(`[fetch:${app.name}] Email "${subj}" failed — rolled back, will be retried on next fetch: ${e.message}`)
      if (patchId) {
        try { deletePatch(patchId) } catch (de) { log.error(`[fetch:${app.name}] Rollback of patchId=${patchId} failed: ${de.message}`) }
      }
      missingPaths.length = missingBefore
      logDeployment({ patchId: null, appId: app.id, action: 'fetch-email', status: 'failed', detail: `"${subj}": ${e.message}` })
      failed.push({ subject: subj, error: e.message })
    }
  }

  return { fetched, duplicates, scanned, missingPaths, failed }
}

async function fetchAll(appIds, sinceDate, allApps, toDate) {
  let totalFetched    = 0
  let totalDuplicates = 0
  let totalScanned    = 0
  let allMissing      = []
  const errors        = []

  for (const appId of appIds) {
    const app = allApps.find(a => a.id === appId)
    if (!app) continue
    try {
      const { fetched, duplicates, scanned, missingPaths, failed } = await fetchForApp(app, sinceDate, toDate)
      totalFetched    += fetched
      totalDuplicates += (duplicates || 0)
      totalScanned    += (scanned || 0)
      allMissing       = allMissing.concat(missingPaths)
      if (failed?.length) {
        errors.push({
          appId, appName: app.name,
          error: `${failed.length} email(s) could not be imported and will be retried on the next fetch (check the connection to the patch folder). First: "${failed[0].subject}" — ${failed[0].error}`
        })
      }
    } catch (e) {
      errors.push({ appId, appName: app.name, error: e.message })
    }
  }

  return { fetched: totalFetched, duplicates: totalDuplicates, scanned: totalScanned, missingPaths: allMissing, errors }
}

module.exports = { fetchAll, fetchForApp }
