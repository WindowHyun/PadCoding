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

    private val DOTTED_TAIL = Regex("(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
    private val HEX_GROUP = Regex("^[0-9a-f]{1,4}$")

    /** The 8 groups of an IPv6 literal (with `::` and an optional dotted IPv4 tail), or null if it is not one. Pure parsing. */
    private fun parseIpv6(host: String): List<Int>? {
        if (host.count { it == ':' } < 2) return null
        var h = host
        DOTTED_TAIL.find(h)?.let { m ->
            if (m.range.first == 0 || h[m.range.first - 1] != ':') return null // the IPv4 tail must follow a ':'
            val parts = m.groupValues.drop(1)
            if (parts.any { it.length > 1 && it.startsWith('0') }) return null // same rule as plain IPv4
            val o = parts.map { it.toInt() }
            if (o.any { it > 255 }) return null
            h = h.substring(0, m.range.first) + Integer.toHexString((o[0] shl 8) or o[1]) + ":" + Integer.toHexString((o[2] shl 8) or o[3])
        }
        val halves = h.split("::")
        if (halves.size > 2) return null
        fun groups(s: String): List<String> = if (s.isEmpty()) emptyList<String>() else s.split(':')
        val head = groups(halves[0])
        val tail: List<String> = if (halves.size == 2) groups(halves[1]) else emptyList<String>()
        val fill = 8 - head.size - tail.size
        if (if (halves.size == 1) fill != 0 else fill < 1) return null
        val all = head + List(fill) { "0" } + tail
        if (all.any { !HEX_GROUP.matches(it) }) return null
        return all.map { it.toInt(16) }
    }

    /** The IPv4 address inside an IPv4-mapped IPv6 literal (::ffff:a.b.c.d in any spelling), or null. */
    private fun mappedIpv4(host: String): String? {
        val g = parseIpv6(host) ?: return null
        if (g.take(5).any { it != 0 } || g[5] != 0xffff) return null
        return "${g[6] shr 8}.${g[6] and 255}.${g[7] shr 8}.${g[7] and 255}"
    }

    /** True for addresses where plain http is acceptable: this device, the home network, Tailscale. */
    fun isPrivateHost(rawHost: String): Boolean {
        val host = rawHost.trim().removePrefix("[").removeSuffix("]").lowercase()
            .let { h -> // "pc.local." is "pc.local": one trailing dot, and only where the name is private anyway (never "ai." -> "ai")
                val bare = h.dropLast(1)
                val ipv4 = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(bare)
                if (!h.contains(':') && h.endsWith(".") && !h.endsWith("..") && (ipv4 || bare == "localhost" || PRIVATE_SUFFIXES.any { bare.length > it.length && bare.endsWith(it) })) bare else h
            }
        if (host.isEmpty() || host.contains('%')) return false // (a zone id such as fe80::1%wlan0 does not work in a URL anyway)
        if (host == "localhost") return true
        // IPv4 written as an IPv6 address (::ffff:192.168.0.5 or ::ffff:c0a8:5): judge the IPv4 part
        mappedIpv4(host)?.let { return isPrivateHost(it) }
        if (host.contains(':')) {
            // IPv6: link-local (fe80::/10) and unique local (fc00::/7, which includes Tailscale's fd7a:...)
            val g = parseIpv6(host) ?: return false
            if (g.take(7).all { it == 0 } && g[7] == 1) return true // ::1 in any spelling
            return (g[0] and 0xffc0) == 0xfe80 || (g[0] and 0xfe00) == 0xfc00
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
        return bare || PRIVATE_SUFFIXES.any { host.length > it.length && host.endsWith(it) }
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
