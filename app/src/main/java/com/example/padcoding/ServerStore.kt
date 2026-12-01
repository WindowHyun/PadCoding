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
    /** The encrypted token as stored, when it could not be decrypted. Kept so saving the list never erases it. */
    val unreadableToken: String? = null,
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
            val enc = if (o.has("tokenEnc")) o.getString("tokenEnc") else null
            val token = when {
                enc != null -> TokenCipher.decrypt(enc)
                else -> o.optString("token").also { if (it.isNotEmpty()) legacy = true }
            }
            // A server saved without a token has tokenEnc = "" (TokenCipher.encrypt("") is ""), so only a non-empty
            // stored value that decrypts to nothing counts as unreadable.
            val lost = if (enc != null && enc.isNotEmpty() && token.isEmpty()) enc else null
            Server(o.getString("id"), o.getString("name"), o.getString("baseUrl"), token, lost)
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
                    .put("tokenEnc", if (s.token.isEmpty() && s.unreadableToken != null) s.unreadableToken else TokenCipher.encrypt(s.token))
            )
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, arr.toString()).apply()
    }

    /** Name endings used on home routers and company networks (and Tailscale's .ts.net), never on the public internet. */
    private val PRIVATE_SUFFIXES = listOf(
        ".local", ".lan", ".home.arpa", ".internal", ".localdomain", ".fritz.box", ".ts.net",
    )

    // hex groups with ':' (at least two ':'), optionally ending in a dotted IPv4: the only shape of an IPv6 literal
    private val IPV6_SHAPE = Regex("^(?:[0-9a-f]{0,4}:){2,7}(?:[0-9a-f]{1,4}|\\d{1,3}(?:\\.\\d{1,3}){3})$")
    private val DOTTED_TAIL = Regex("(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")

    /** The IPv4 address inside an IPv4-mapped IPv6 literal (::ffff:a.b.c.d in any spelling), or null. Pure parsing: no lookups. */
    private fun mappedIpv4(host: String): String? {
        if (!IPV6_SHAPE.matches(host)) return null
        var h = host
        DOTTED_TAIL.find(h)?.let { m ->
            val o = m.groupValues.drop(1).map { it.toInt() }
            if (o.any { it > 255 } || m.groupValues.drop(1).any { it.length > 1 && it.startsWith('0') }) return null // same rule as plain IPv4
            h = h.substring(0, m.range.first) + Integer.toHexString((o[0] shl 8) or o[1]) + ":" + Integer.toHexString((o[2] shl 8) or o[3])
        }
        val halves = h.split("::")
        if (halves.size > 2) return null
        val head = if (halves[0].isEmpty()) emptyList() else halves[0].split(':')
        val tail = if (halves.size == 1 || halves[1].isEmpty()) emptyList() else halves[1].split(':')
        val fill = 8 - head.size - tail.size
        if (if (halves.size == 1) fill != 0 else fill < 1) return null
        val groups = (head + List(fill) { "0" } + tail).map { it.toIntOrNull(16) ?: return null }
        if (groups.size != 8 || groups.any { it > 0xffff }) return null
        if (groups.take(5).any { it != 0 } || groups[5] != 0xffff) return null
        return "${groups[6] shr 8}.${groups[6] and 255}.${groups[7] shr 8}.${groups[7] and 255}"
    }

    /** True for addresses where plain http is acceptable: this device, the home network, Tailscale. */
    fun isPrivateHost(rawHost: String): Boolean {
        val host = rawHost.trim().removePrefix("[").removeSuffix("]").lowercase()
        if (host.isEmpty()) return false
        if (host == "localhost" || host == "::1") return true
        // IPv4 written as an IPv6 address (::ffff:192.168.0.5 or ::ffff:c0a8:5): judge the IPv4 part
        mappedIpv4(host)?.let { return isPrivateHost(it) }
        if (host.contains(':')) {
            if (!IPV6_SHAPE.matches(host)) return false // not an IPv6 address at all
            // IPv6: link-local (fe80::/10) and unique local (fc00::/7, which includes Tailscale's fd7a:...)
            val first = host.substringBefore(':').toIntOrNull(16) ?: return false
            return (first and 0xffc0) == 0xfe80 || (first and 0xfe00) == 0xfc00
        }
        val parts = host.split('.')
        if (parts.size == 4 && parts.all { it.isNotEmpty() && it.all(Char::isDigit) }) {
            // Leading zeros are octal or ambiguous in some resolvers: not an address we vouch for.
            if (parts.any { it.length > 1 && it.startsWith('0') }) return false
            val n = parts.map { it.toIntOrNull() ?: return false }
            if (n.any { it > 255 }) return false
            return n[0] == 127 || n[0] == 10 ||
                (n[0] == 172 && n[1] in 16..31) ||
                (n[0] == 192 && n[1] == 168) ||
                (n[0] == 169 && n[1] == 254) ||
                (n[0] == 100 && n[1] in 64..127)
        }
        // Names: a bare name (PC name, Tailscale short name), .local and .home.arpa are the home network,
        // .ts.net is Tailscale (encrypted anyway). Any other domain name is the internet and needs https.
        // (a name made of digits or 0x... is a number the resolver turns into an address, e.g. 134744072 = 8.8.8.8)
        val bare = !host.contains('.') && !host.all { it.isDigit() } && !host.startsWith("0x")
        return bare || PRIVATE_SUFFIXES.any { host.endsWith(it) }
    }

    /** http:// is only for private addresses; anything on the internet has to be https://. */
    fun cleartextAllowed(baseUrl: String): Boolean {
        if (baseUrl.startsWith("https://")) return true
        val host = runCatching { Uri.parse(baseUrl).host }.getOrNull() ?: return false
        return isPrivateHost(host)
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
        // Uri.getHost() keeps the brackets of an IPv6 address; they are added back below.
        val host = uri.host?.removePrefix("[")?.removeSuffix("]")?.takeIf { it.isNotEmpty() } ?: return null
        val port = if (uri.port != -1) uri.port else if (scheme == "http") DEFAULT_PORT else -1
        val hostPart = if (host.contains(':')) "[$host]" else host
        val base = if (port == -1) "$scheme://$hostPart" else "$scheme://$hostPart:$port"
        val token = runCatching { uri.getQueryParameter("token") }.getOrNull()?.takeIf { it.isNotEmpty() }
        return base to token
    }
}
