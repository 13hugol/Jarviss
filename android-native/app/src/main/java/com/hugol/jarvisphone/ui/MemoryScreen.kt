package com.hugol.jarvisphone.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.Toast
import com.hugol.jarvisphone.JarvisCoreBridge
import org.json.JSONArray
import org.json.JSONObject

/**
 * Interactive Memory CRUD screen matching PC/Android parity:
 * Flows (search, add, done, 1-tap Replay saved workflow, delete),
 * Facts, Reminders, Snippets (copy/delete), Moments, Notes (Second Brain editor), Timers + Undo.
 */
object MemoryScreen {
    private var activeTab = "flows"
    private var searchQ = ""
    private var editNoteId: String? = null
    private var editNoteTitle = ""
    private var editNoteTags = ""
    private var editNoteBody = ""

    fun build(
        ctx: Context,
        onReplayWorkflow: (JSONArray) -> Unit,
        onRefresh: () -> Unit,
    ): LinearLayout {
        val snap = JarvisCoreBridge.snapshot()
        val accent = JarvisTheme.accentForLook(snap.optJSONObject("config")?.optString("look"))
        val root = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }

        // Tab strip
        val tabsScroll = HorizontalScrollView(ctx).apply { isHorizontalScrollBarEnabled = false }
        val tabsRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 0, 0, JarvisTheme.dp(ctx, 8))
        }
        val tabs = listOf(
            "flows" to "FLOWS",
            "facts" to "FACTS",
            "commitments" to "REMIND",
            "snippets" to "SNIP",
            "moments" to "MOMENT",
            "notes" to "NOTES",
            "timers" to "TIMERS",
        )
        for ((id, lbl) in tabs) {
            val count = snap.optJSONArray(id)?.length() ?: 0
            tabsRow.addView(JarvisTheme.pillButton(ctx, "$lbl ($count)", activeTab == id, accent) {
                activeTab = id
                onRefresh()
            }.apply {
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    rightMargin = JarvisTheme.dp(ctx, 5)
                }
            })
        }
        tabsScroll.addView(tabsRow)
        root.addView(tabsScroll)

        // Undo + Search bar (hidden for notes editor)
        if (activeTab != "notes" && activeTab != "timers") {
            val sRow = JarvisTheme.row(ctx, 8)
            val sIn = JarvisTheme.input(ctx, "Search $activeTab…", searchQ).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    rightMargin = JarvisTheme.dp(ctx, 6)
                }
            }
            sRow.addView(sIn)
            sRow.addView(JarvisTheme.pillButton(ctx, "GO", false, accent) {
                searchQ = sIn.text.toString().trim()
                onRefresh()
            })
            if ((snap.optJSONArray("undo")?.length() ?: 0) > 0) {
                sRow.addView(JarvisTheme.pillButton(ctx, "UNDO", false, JarvisTheme.WARN) {
                    toast(ctx, JarvisCoreBridge.runLocalTool("undo", JSONObject()).optString("output"))
                    onRefresh()
                })
            }
            root.addView(sRow)
        }

        val q = searchQ.lowercase()
        when (activeTab) {
            "flows" -> buildFlows(ctx, root, snap.optJSONArray("flows") ?: JSONArray(), q, accent, onReplayWorkflow, onRefresh)
            "facts" -> buildFacts(ctx, root, snap.optJSONArray("facts") ?: JSONArray(), q, accent, onRefresh)
            "commitments" -> buildReminders(ctx, root, snap.optJSONArray("commitments") ?: JSONArray(), q, accent, onRefresh)
            "snippets" -> buildSnippets(ctx, root, snap.optJSONArray("snippets") ?: JSONArray(), q, accent, onRefresh)
            "moments" -> buildMoments(ctx, root, snap.optJSONArray("moments") ?: JSONArray(), q, accent, onRefresh)
            "notes" -> buildNotes(ctx, root, snap.optJSONArray("notes") ?: JSONArray(), accent, onRefresh)
            "timers" -> buildTimers(ctx, root, snap.optJSONArray("timers") ?: JSONArray(), accent, onRefresh)
        }
        return root
    }

    private fun buildFlows(
        ctx: Context, root: LinearLayout, arr: JSONArray, q: String, accent: Int,
        onReplayWorkflow: (JSONArray) -> Unit, onRefresh: () -> Unit,
    ) {
        root.addView(JarvisTheme.card(ctx).apply {
            val addIn = JarvisTheme.input(ctx, "Add a flow or task to remember…")
            val row = JarvisTheme.row(ctx, 4)
            row.addView(addIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
            row.addView(JarvisTheme.pillButton(ctx, "ADD", true, accent) {
                val txt = addIn.text.toString().trim()
                if (txt.isEmpty()) return@pillButton
                val r = JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "add").put("text", txt))
                toast(ctx, r.optString("output"))
                onRefresh()
            })
            addView(row)
        })
        var shown = 0
        for (i in 0 until arr.length()) {
            if (shown >= 50) break
            val f = arr.optJSONObject(i) ?: continue
            val title = f.optString("title")
            val text = f.optString("text")
            if (q.isNotEmpty() && !title.lowercase().contains(q) && !text.lowercase().contains(q)) continue
            val id = f.optString("id")
            val status = f.optString("status", "open")
            val wf = f.optJSONArray("workflow_steps")
            root.addView(JarvisTheme.card(ctx, 10).apply {
                addView(JarvisTheme.monoText(ctx, title, accent, 11.5f))
                addView(JarvisTheme.monoText(ctx, "${status.uppercase()} · ${text.take(140)}", JarvisTheme.DIM, 10.5f).apply {
                    setPadding(0, JarvisTheme.dp(ctx, 2), 0, JarvisTheme.dp(ctx, 6))
                })
                val btns = JarvisTheme.row(ctx, 0)
                if (wf != null && wf.length() > 0) {
                    btns.addView(JarvisTheme.pillButton(ctx, "RUN (${wf.length()})", true, accent) { onReplayWorkflow(wf) }.apply {
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 6) }
                    })
                }
                if (status != "done") {
                    btns.addView(JarvisTheme.pillButton(ctx, "DONE", false, accent) {
                        JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "update").put("id", id).put("status", "done"))
                        onRefresh()
                    }.apply {
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 6) }
                    })
                }
                btns.addView(JarvisTheme.dangerBtn(ctx, "DEL") {
                    toast(ctx, JarvisCoreBridge.runLocalTool("flows", JSONObject().put("action", "remove").put("id", id)).optString("output"))
                    onRefresh()
                })
                addView(btns)
            })
            shown++
        }
        if (shown == 0) root.addView(JarvisTheme.monoText(ctx, "No matching flows.", JarvisTheme.DIM, 11f))
    }

    private fun buildFacts(ctx: Context, root: LinearLayout, arr: JSONArray, q: String, accent: Int, onRefresh: () -> Unit) {
        root.addView(JarvisTheme.card(ctx).apply {
            val fIn = JarvisTheme.input(ctx, "Add a fact about yourself or preferences…")
            val row = JarvisTheme.row(ctx, 0)
            row.addView(fIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
            row.addView(JarvisTheme.pillButton(ctx, "SAVE", true, accent) {
                val txt = fIn.text.toString().trim()
                if (txt.isEmpty()) return@pillButton
                toast(ctx, JarvisCoreBridge.runLocalTool("memory", JSONObject().put("action", "remember_fact").put("text", txt)).optString("output"))
                onRefresh()
            })
            addView(row)
        })
        for (i in 0 until arr.length()) {
            val f = arr.optJSONObject(i) ?: continue
            val txt = f.optString("text")
            if (q.isNotEmpty() && !txt.lowercase().contains(q)) continue
            val id = f.optString("id")
            root.addView(JarvisTheme.card(ctx, 10).apply {
                val r = JarvisTheme.row(ctx, 0)
                r.addView(JarvisTheme.monoText(ctx, txt, JarvisTheme.INK, 11.5f).apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
                r.addView(JarvisTheme.dangerBtn(ctx, "✕") {
                    JarvisCoreBridge.runLocalTool("memory", JSONObject().put("action", "forget_fact").put("query", id))
                    onRefresh()
                })
                addView(r)
            })
        }
    }

    private fun buildReminders(ctx: Context, root: LinearLayout, arr: JSONArray, q: String, accent: Int, onRefresh: () -> Unit) {
        root.addView(JarvisTheme.card(ctx).apply {
            val tIn = JarvisTheme.input(ctx, "Reminder text…")
            val dIn = JarvisTheme.input(ctx, "Due (optional, e.g. 5pm)")
            addView(tIn)
            val row = JarvisTheme.row(ctx, 0)
            row.addView(dIn.apply { layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
            row.addView(JarvisTheme.pillButton(ctx, "ADD", true, accent) {
                val txt = tIn.text.toString().trim()
                if (txt.isEmpty()) return@pillButton
                toast(ctx, JarvisCoreBridge.runLocalTool("memory", JSONObject().put("action", "add_reminder").put("text", txt).put("due", dIn.text.toString().trim())).optString("output"))
                onRefresh()
            })
            addView(row)
        })
        for (i in 0 until arr.length()) {
            val c = arr.optJSONObject(i) ?: continue
            val txt = c.optString("text")
            if (q.isNotEmpty() && !txt.lowercase().contains(q)) continue
            val id = c.optString("id")
            val st = c.optString("status", "open")
            val due = c.optString("due")
            root.addView(JarvisTheme.card(ctx, 10).apply {
                addView(JarvisTheme.monoText(ctx, txt, JarvisTheme.INK, 11.5f))
                addView(JarvisTheme.monoText(ctx, "${st.uppercase()}${if (due.isNotEmpty()) " · due $due" else ""}", JarvisTheme.DIM, 10.5f).apply {
                    setPadding(0, JarvisTheme.dp(ctx, 2), 0, JarvisTheme.dp(ctx, 6))
                })
                val btns = JarvisTheme.row(ctx, 0)
                if (st == "open") {
                    btns.addView(JarvisTheme.pillButton(ctx, "DONE", false, accent) {
                        JarvisCoreBridge.runLocalTool("memory", JSONObject().put("action", "update_reminder").put("id", id).put("status", "done"))
                        onRefresh()
                    }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
                }
                btns.addView(JarvisTheme.dangerBtn(ctx, "DEL") {
                    JarvisCoreBridge.runLocalTool("memory", JSONObject().put("action", "remove_reminder").put("id", id))
                    onRefresh()
                })
                addView(btns)
            })
        }
    }

    private fun buildSnippets(ctx: Context, root: LinearLayout, arr: JSONArray, q: String, accent: Int, onRefresh: () -> Unit) {
        root.addView(JarvisTheme.card(ctx).apply {
            val tIn = JarvisTheme.input(ctx, "Snippet title")
            val bIn = JarvisTheme.input(ctx, "Snippet text (secrets blocked automatically)…", multiLine = true)
            addView(tIn)
            addView(bIn)
            addView(JarvisTheme.pillButton(ctx, "SAVE SNIPPET", true, accent) {
                val res = JarvisCoreBridge.runLocalTool("snippet", JSONObject().put("action", "save").put("title", tIn.text.toString().trim()).put("text", bIn.text.toString()))
                toast(ctx, res.optString("output"))
                onRefresh()
            })
        })
        for (i in 0 until arr.length()) {
            val s = arr.optJSONObject(i) ?: continue
            val title = s.optString("title")
            val text = s.optString("text")
            if (q.isNotEmpty() && !title.lowercase().contains(q) && !text.lowercase().contains(q)) continue
            val id = s.optString("id")
            root.addView(JarvisTheme.card(ctx, 10).apply {
                addView(JarvisTheme.monoText(ctx, title, accent, 11.5f))
                addView(JarvisTheme.monoText(ctx, text.take(160), JarvisTheme.DIM, 10.5f).apply { setPadding(0, JarvisTheme.dp(ctx, 2), 0, JarvisTheme.dp(ctx, 6)) })
                val btns = JarvisTheme.row(ctx, 0)
                btns.addView(JarvisTheme.pillButton(ctx, "COPY", false, accent) {
                    ctx.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("jarvis", text))
                    toast(ctx, "Copied snippet.")
                }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
                btns.addView(JarvisTheme.dangerBtn(ctx, "DEL") {
                    toast(ctx, JarvisCoreBridge.runLocalTool("snippet", JSONObject().put("action", "delete").put("id", id)).optString("output"))
                    onRefresh()
                })
                addView(btns)
            })
        }
    }

    private fun buildMoments(ctx: Context, root: LinearLayout, arr: JSONArray, q: String, accent: Int, onRefresh: () -> Unit) {
        root.addView(JarvisTheme.card(ctx).apply {
            val tIn = JarvisTheme.input(ctx, "Moment title")
            val nIn = JarvisTheme.input(ctx, "Note")
            addView(tIn)
            addView(nIn)
            addView(JarvisTheme.pillButton(ctx, "SAVE MOMENT", true, accent) {
                val res = JarvisCoreBridge.runLocalTool("moments", JSONObject().put("action", "save").put("title", tIn.text.toString().trim().ifEmpty { "Moment" }).put("note", nIn.text.toString().trim()))
                toast(ctx, res.optString("output"))
                onRefresh()
            })
        })
        for (i in 0 until arr.length()) {
            val m = arr.optJSONObject(i) ?: continue
            val title = m.optString("title")
            val note = m.optString("note")
            if (q.isNotEmpty() && !title.lowercase().contains(q) && !note.lowercase().contains(q)) continue
            val id = m.optString("id")
            root.addView(JarvisTheme.card(ctx, 10).apply {
                val r = JarvisTheme.row(ctx, 0)
                r.addView(LinearLayout(ctx).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { rightMargin = JarvisTheme.dp(ctx, 6) }
                    addView(JarvisTheme.monoText(ctx, title, accent, 11.5f))
                    if (note.isNotEmpty()) addView(JarvisTheme.monoText(ctx, note, JarvisTheme.DIM, 10.5f))
                })
                r.addView(JarvisTheme.dangerBtn(ctx, "DEL") {
                    JarvisCoreBridge.runLocalTool("moments", JSONObject().put("action", "forget").put("id", id))
                    onRefresh()
                })
                addView(r)
            })
        }
    }

    private fun buildNotes(ctx: Context, root: LinearLayout, arr: JSONArray, accent: Int, onRefresh: () -> Unit) {
        root.addView(JarvisTheme.card(ctx).apply {
            addView(JarvisTheme.heading(ctx, "Second Brain Notes", "Persistent notes Jarvis references on every Live call", accent))
            val tIn = JarvisTheme.input(ctx, "Note title", editNoteTitle)
            val tagsIn = JarvisTheme.input(ctx, "Tags (comma separated)", editNoteTags)
            val bIn = JarvisTheme.input(ctx, "Write notes here…", editNoteBody, multiLine = true)
            addView(tIn)
            addView(tagsIn)
            addView(bIn)
            val r = JarvisTheme.row(ctx, 0)
            r.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, "NEW", false, accent) {
                editNoteId = null; editNoteTitle = ""; editNoteTags = ""; editNoteBody = ""
                onRefresh()
            }, 2))
            r.addView(JarvisTheme.equalWeight(ctx, JarvisTheme.pillButton(ctx, if (editNoteId != null) "UPDATE NOTE" else "SAVE NOTE", true, accent) {
                val args = JSONObject()
                    .put("action", "write")
                    .put("title", tIn.text.toString().trim().ifEmpty { "Untitled" })
                    .put("tags", tagsIn.text.toString().trim())
                    .put("body", bIn.text.toString())
                editNoteId?.let { args.put("id", it) }
                val res = JarvisCoreBridge.runLocalTool("notes", args)
                toast(ctx, res.optString("output"))
                editNoteId = null; editNoteTitle = ""; editNoteTags = ""; editNoteBody = ""
                onRefresh()
            }, 2))
            addView(r)
        })
        for (i in 0 until arr.length()) {
            val n = arr.optJSONObject(i) ?: continue
            val id = n.optString("id")
            val title = n.optString("title")
            val body = n.optString("body")
            val tags = (0 until (n.optJSONArray("tags")?.length() ?: 0)).joinToString(", ") { n.optJSONArray("tags")!!.optString(it) }
            root.addView(JarvisTheme.card(ctx, 10).apply {
                addView(JarvisTheme.monoText(ctx, title, accent, 11.5f))
                addView(JarvisTheme.monoText(ctx, body.take(120), JarvisTheme.DIM, 10.5f).apply { setPadding(0, JarvisTheme.dp(ctx, 2), 0, JarvisTheme.dp(ctx, 6)) })
                val btns = JarvisTheme.row(ctx, 0)
                btns.addView(JarvisTheme.pillButton(ctx, "EDIT", false, accent) {
                    editNoteId = id; editNoteTitle = title; editNoteTags = tags; editNoteBody = body
                    onRefresh()
                }.apply { layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { rightMargin = JarvisTheme.dp(ctx, 6) } })
                btns.addView(JarvisTheme.dangerBtn(ctx, "DEL") {
                    toast(ctx, JarvisCoreBridge.runLocalTool("notes", JSONObject().put("action", "delete").put("id", id)).optString("output"))
                    onRefresh()
                })
                addView(btns)
            })
        }
    }

    private fun buildTimers(ctx: Context, root: LinearLayout, arr: JSONArray, accent: Int, onRefresh: () -> Unit) {
        root.addView(JarvisTheme.card(ctx).apply {
            val dIn = JarvisTheme.input(ctx, "3m, 90s, 1h")
            val lIn = JarvisTheme.input(ctx, "Label")
            addView(dIn); addView(lIn)
            addView(JarvisTheme.pillButton(ctx, "START TIMER", true, accent) {
                toast(ctx, JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "set").put("duration", dIn.text.toString().trim().ifEmpty { "3m" }).put("label", lIn.text.toString().trim().ifEmpty { "Timer" })).optString("output"))
                onRefresh()
            })
        })
        for (i in 0 until arr.length()) {
            val t = arr.optJSONObject(i) ?: continue
            val id = t.optString("id")
            val st = t.optString("status")
            root.addView(JarvisTheme.card(ctx, 10).apply {
                val r = JarvisTheme.row(ctx, 0)
                r.addView(JarvisTheme.monoText(ctx, "${t.optString("label")} · ${if (st == "done") "DONE" else JarvisTheme.fmtRemaining(t.optLong("remaining_ms"))}", JarvisTheme.INK, 11.5f).apply {
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                })
                if (st == "running") r.addView(JarvisTheme.pillButton(ctx, "‖", false, accent) {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "pause").put("id", id)); onRefresh()
                })
                if (st == "paused") r.addView(JarvisTheme.pillButton(ctx, "▶", false, accent) {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "resume").put("id", id)); onRefresh()
                })
                r.addView(JarvisTheme.pillButton(ctx, "+1m", false, accent) {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "extend").put("id", id).put("duration", "1m")); onRefresh()
                })
                r.addView(JarvisTheme.dangerBtn(ctx, "✕") {
                    JarvisCoreBridge.runLocalTool("timer", JSONObject().put("action", "cancel").put("id", id)); onRefresh()
                })
                addView(r)
            })
        }
    }

    private fun toast(ctx: Context, msg: String?) {
        if (!msg.isNullOrBlank()) Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show()
    }
}
