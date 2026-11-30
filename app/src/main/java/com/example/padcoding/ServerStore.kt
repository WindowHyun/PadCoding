package com.example.padcoding

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** A PadCoding server the app can connect to: a PC over Wi-Fi/Tailscale, or this tablet (Termux). */
data class Server(
    val id: String = UUID.randomUUID().toString(),
    val name: String,
    val baseUrl: String,
    val token: String,
) {
    /** URL that logs in with the token; the server turns it into a cookie and redirects to "/". */
    fun loginUrl(): String =
        if (token.isEmpty()) "$baseUrl/" else "$baseUrl/?token=${Uri.encode(token)}"
}

object ServerStore {
    private const val PREFS = "servers"
    private const val KEY = "list"
    const val DEFAULT_PORT = 7681

    fun load(context: Context): MutableList<Server> {
        val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, "[]")
        val arr = JSONArray(raw)
        var legacy = false
        val list = MutableList(arr.length()) { i ->
            val o = arr.getJSONObject(i)
            val token = when {
                o.has("tokenEnc") -> TokenCipher.decrypt(o.getString("tokenEnc"))
                else -> o.optString("token").also { if (it.isNotEmpty()) legacy = true }
            }
            Server(o.getString("id"), o.getString("name"), o.getString("baseUrl"), token)
        }
        // Older versions stored tokens in plain text: re-save them encrypted.
        if (legacy) save(context, list)
        return list
    }

    fun save(context: Context, servers: List<Server>) {
        val arr = JSONArray()
        for (s in servers) {
            arr.put(
                JSONObject().put("id", s.id).put("name", s.name).put("baseUrl", s.baseUrl)
                    .put("tokenEnc", TokenCipher.encrypt(s.token))
            )
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, arr.toString()).apply()
    }

    /**
     * Accepts what the PC server prints ("http://192.168.0.10:7681/?token=abc") or just
     * "192.168.0.10". Returns base URL ("http://host:port") and the token found in it, or null.
     */
    fun parseAddress(input: String): Pair<String, String?>? {
        var text = input.trim()
        if (text.isEmpty()) return null
        if (!text.contains("://")) text = "http://$text"
        val uri = Uri.parse(text)
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.takeIf { it.isNotEmpty() } ?: return null
        val port = if (uri.port != -1) uri.port else if (scheme == "http") DEFAULT_PORT else -1
        val hostPart = if (host.contains(':')) "[$host]" else host
        val base = if (port == -1) "$scheme://$hostPart" else "$scheme://$hostPart:$port"
        val token = runCatching { uri.getQueryParameter("token") }.getOrNull()?.takeIf { it.isNotEmpty() }
        return base to token
    }
}
