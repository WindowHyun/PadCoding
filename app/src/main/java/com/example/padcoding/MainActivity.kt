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
                v.findViewById<TextView>(R.id.url).text = s.baseUrl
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
        findViewById<View>(R.id.btn_local).setOnClickListener {
            showEditor(null, presetName = getString(R.string.local_name), presetUrl = "http://127.0.0.1:${ServerStore.DEFAULT_PORT}")
        }
        updateEmpty()
    }

    private fun open(s: Server) {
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
                val finalToken = urlToken ?: token.text.toString().trim()
                val finalName = name.text.toString().trim().ifEmpty { base.substringAfter("://") }
                val server = Server(existing?.id ?: java.util.UUID.randomUUID().toString(), finalName, base, finalToken)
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
