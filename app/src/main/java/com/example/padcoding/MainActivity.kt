package com.example.padcoding

import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.ListView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning

/** Saved servers. Tap to open the terminal, long-press to edit or delete. */
class MainActivity : AppCompatActivity() {

    private lateinit var servers: MutableList<Server>
    private lateinit var adapter: ArrayAdapter<Server>

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        fitContent(findViewById(R.id.root))

        servers = ServerStore.load(this)
        adapter = object : ArrayAdapter<Server>(this, R.layout.item_server, servers) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val v = convertView ?: LayoutInflater.from(context).inflate(R.layout.item_server, parent, false)
                val s = getItem(position)!!
                v.findViewById<TextView>(R.id.name).text = s.name
                v.findViewById<TextView>(R.id.url).text =
                    if (s.unreadableToken != null) getString(R.string.token_unreadable) else s.baseUrl
                return v
            }
        }

        val list = findViewById<ListView>(R.id.list)
        list.adapter = adapter
        list.setOnItemClickListener { _, _, pos, _ -> open(servers[pos]) }
        list.setOnItemLongClickListener { _, _, pos, _ ->
            val s = servers[pos]
            AlertDialog.Builder(this)
                .setTitle(s.name)
                .setItems(arrayOf(getString(R.string.edit), getString(R.string.delete))) { _, which ->
                    if (which == 0) showEditor(s) else {
                        servers.removeAt(pos)
                        persist()
                    }
                }
                .show()
            true
        }

        findViewById<View>(R.id.btn_add).setOnClickListener { showEditor(null) }
        findViewById<View>(R.id.btn_scan).setOnClickListener { scanQr() }
        findViewById<View>(R.id.btn_local).setOnClickListener {
            showEditor(null, presetName = getString(R.string.local_name), presetUrl = "http://127.0.0.1:${ServerStore.DEFAULT_PORT}")
        }
        updateEmpty()
    }

    /** Scan the QR code shown by the PC (PadCoding tray app or server window). */
    private fun scanQr() {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { code -> onScanned(code.rawValue.orEmpty()) }
            .addOnFailureListener { e ->
                Toast.makeText(this, getString(R.string.scan_failed, e.localizedMessage ?: ""), Toast.LENGTH_LONG).show()
            }
    }

    private fun onScanned(text: String) {
        if (isFinishing || isDestroyed) { // the result of a scan that outlived this screen: its list is stale, so say so
            Toast.makeText(applicationContext, R.string.scan_not_saved, Toast.LENGTH_LONG).show()
            return
        }
        val parsed = ServerStore.parseAddress(text)
        val token = parsed?.second
        if (parsed == null || token == null) {
            Toast.makeText(this, R.string.scan_not_padcoding, Toast.LENGTH_LONG).show()
            return
        }
        val base = parsed.first
        if (!ServerStore.cleartextAllowed(base)) {
            Toast.makeText(this, R.string.cleartext_refused, Toast.LENGTH_LONG).show()
            return
        }
        val https = base.startsWith("https://")
        // Same server already saved: nothing to do.
        if (servers.any { it.baseUrl == base && it.token == token }) {
            Toast.makeText(this, R.string.scan_exists, Toast.LENGTH_SHORT).show()
            return
        }
        // Same address, different token (the token was rotated, or another PC took over the address): ask first.
        val sameUrl = servers.indexOfFirst { it.baseUrl == base && it.unreadableToken == null }
        if (sameUrl >= 0) {
            val target = servers[sameUrl]
            AlertDialog.Builder(this)
                .setTitle(target.name)
                .setMessage(R.string.scan_token_message)
                .setCancelable(false)
                .setPositiveButton(R.string.scan_replace) { _, _ ->
                    val now = servers.indexOfFirst { it.id == target.id }
                    if (now >= 0) {
                        servers[now] = servers[now].copy(token = token)
                        persist()
                        Toast.makeText(this, getString(R.string.scan_token_updated, servers[now].name), Toast.LENGTH_LONG).show()
                    } else {
                        Toast.makeText(this, R.string.scan_replace_failed, Toast.LENGTH_LONG).show()
                        showEditor(null, presetName = defaultName(https), presetUrl = text)
                    }
                }
                .setNegativeButton(R.string.scan_add_new) { _, _ ->
                    showEditor(null, presetName = defaultName(https), presetUrl = text)
                }
                .show()
            return
        }
        // A saved server whose token could not be read: scanning its QR again puts the token back.
        val broken = servers.indexOfFirst { it.unreadableToken != null && it.baseUrl == base }
        if (broken >= 0) {
            servers[broken] = servers[broken].copy(token = token, unreadableToken = null)
            persist()
            Toast.makeText(this, getString(R.string.scan_token_restored, servers[broken].name), Toast.LENGTH_LONG).show()
            return
        }
        // Internet address changed (temporary tunnels get a new URL on every start): update it.
        val idx = servers.indexOfFirst { it.token == token && it.baseUrl.startsWith("https://") == https && https }
        if (idx >= 0 && servers.none { it.id != servers[idx].id && it.baseUrl == base }) { // (the duplicate check is defensive: earlier branches already return for a saved address)
            servers[idx] = servers[idx].copy(baseUrl = base)
            persist()
            Toast.makeText(this, getString(R.string.scan_updated, servers[idx].name), Toast.LENGTH_LONG).show()
            return
        }
        // The address changed too (a temporary tunnel gets a new URL on every start): with exactly one unreadable
        // internet server, offer to put this QR's address and token into it instead of adding a duplicate.
        val lost = servers.indices.filter { servers[it].unreadableToken != null && servers[it].baseUrl.startsWith("https://") }
        if (https && lost.size == 1) {
            val i = lost[0]
            val target = servers[i]
            AlertDialog.Builder(this)
                .setTitle(servers[i].name)
                .setMessage(getString(R.string.scan_replace_message, base))
                .setCancelable(false) // only the buttons end it (back and outside taps do not). Rotation keeps it; like any dialog it is gone if the system recreates the screen for another reason, and the QR is then scanned again
                .setPositiveButton(R.string.scan_replace) { _, _ ->
                    // The list can have changed while the dialog was open: find the entry again.
                    val now = servers.indexOfFirst { it.id == target.id && it.unreadableToken != null }
                    if (now < 0 || servers.any { it.id != target.id && it.baseUrl == base }) {
                        Toast.makeText(this, R.string.scan_replace_failed, Toast.LENGTH_LONG).show()
                        showEditor(null, presetName = defaultName(true), presetUrl = text)
                    } else {
                        servers[now] = servers[now].copy(baseUrl = base, token = token, unreadableToken = null)
                        persist()
                        Toast.makeText(this, getString(R.string.scan_replaced, servers[now].name), Toast.LENGTH_LONG).show()
                    }
                }
                .setNegativeButton(R.string.scan_add_new) { _, _ ->
                    showEditor(null, presetName = defaultName(true), presetUrl = text)
                }
                .show()
            return
        }
        val name = defaultName(https)
        showEditor(null, presetName = name, presetUrl = text)
    }

    private fun defaultName(https: Boolean) = getString(if (https) R.string.default_name_internet else R.string.default_name_lan)

    private fun open(s: Server) {
        if (s.unreadableToken != null) {
            Toast.makeText(this, R.string.token_unreadable, Toast.LENGTH_LONG).show()
            return
        }
        if (!ServerStore.cleartextAllowed(s.baseUrl)) {
            Toast.makeText(this, R.string.cleartext_refused, Toast.LENGTH_LONG).show()
            return
        }
        startActivity(
            Intent(this, TerminalActivity::class.java)
                .putExtra(TerminalActivity.EXTRA_URL, s.loginUrl())
                .putExtra(TerminalActivity.EXTRA_NAME, s.name)
        )
    }

    private fun showEditor(existing: Server?, presetName: String = "", presetUrl: String = "") {
        val view = layoutInflater.inflate(R.layout.dialog_server, null)
        val name = view.findViewById<EditText>(R.id.name)
        val url = view.findViewById<EditText>(R.id.url)
        val token = view.findViewById<EditText>(R.id.token)
        name.setText(existing?.name ?: presetName)
        url.setText(existing?.baseUrl ?: presetUrl)
        token.setText(existing?.token ?: "")

        val dialog = AlertDialog.Builder(this)
            .setTitle(if (existing == null) R.string.dialog_add else R.string.dialog_edit)
            .setView(view)
            .setPositiveButton(R.string.save, null)
            .setNegativeButton(R.string.cancel, null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val parsed = ServerStore.parseAddress(url.text.toString())
                if (parsed == null) {
                    Toast.makeText(this, R.string.invalid_url, Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val (base, urlToken) = parsed
                if (!ServerStore.cleartextAllowed(base)) {
                    Toast.makeText(this, R.string.cleartext_refused, Toast.LENGTH_LONG).show()
                    return@setOnClickListener
                }
                val finalToken = urlToken ?: token.text.toString().trim()
                val finalName = name.text.toString().trim().ifEmpty { base.substringAfter("://") }
                // Renaming a server whose token could not be read must not erase the stored token.
                val keepUnreadable = if (finalToken.isEmpty()) existing?.unreadableToken else null
                val server = Server(existing?.id ?: java.util.UUID.randomUUID().toString(), finalName, base, finalToken, keepUnreadable)
                val idx = servers.indexOfFirst { it.id == server.id }
                if (idx >= 0) servers[idx] = server else servers.add(server)
                persist()
                dialog.dismiss()
            }
        }
        dialog.show()
    }

    private fun persist() {
        ServerStore.save(this, servers)
        adapter.notifyDataSetChanged()
        updateEmpty()
    }

    private fun updateEmpty() {
        findViewById<View>(R.id.empty).visibility = if (servers.isEmpty()) View.VISIBLE else View.GONE
    }
}
