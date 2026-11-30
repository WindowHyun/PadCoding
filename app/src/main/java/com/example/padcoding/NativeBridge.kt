package com.example.padcoding

import android.webkit.JavascriptInterface

/**
 * window.PadCodingNative in the terminal page. Kept deliberately tiny: the page can
 * only ask for a notification, nothing else on the device.
 */
class NativeBridge(private val activity: TerminalActivity) {
    @JavascriptInterface
    fun notify(title: String, body: String, sessionId: String) {
        val id = TerminalActivity.safeSession(sessionId) ?: return
        Notifier.showAlert(activity, activity.serverUrl, title.take(80), body.take(300), id)
    }
}
