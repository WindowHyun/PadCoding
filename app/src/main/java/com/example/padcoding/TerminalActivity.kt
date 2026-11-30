package com.example.padcoding

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity

/**
 * Full-screen terminal. The PadCoding server serves the terminal page (xterm.js), so this
 * activity is a WebView pointed at it; the special-key toolbar and session list live in the page.
 */
class TerminalActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_URL = "url"
        const val EXTRA_NAME = "name"
        const val EXTRA_SESSION = "session"

        /** True while a terminal screen is on screen (then the page shows its own toasts). */
        @Volatile var isVisible = false

        private val SESSION_ID = Regex("^[0-9a-f]{1,32}$")

        /** Session ids are hex; anything else never reaches JavaScript. */
        fun safeSession(id: String?): String? = id?.takeIf { SESSION_ID.matches(it) }
    }

    /** Login URL of the server this screen shows (used by notifications to come back here). */
    val serverUrl: String get() = startUrl
    private var pendingSession: String? = null
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    private lateinit var web: WebView
    private lateinit var errorView: View
    private lateinit var startUrl: String
    private var origin: String = ""

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_terminal)
        fitContent(findViewById(R.id.root))
        // Claude Code can work for a long time; keep the screen on while watching it.
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        startUrl = intent.getStringExtra(EXTRA_URL) ?: run { finish(); return }
        if (!ServerStore.cleartextAllowed(startUrl)) {
            Toast.makeText(this, R.string.cleartext_refused, Toast.LENGTH_LONG).show()
            finish()
            return
        }
        origin = Uri.parse(startUrl).let { "${it.scheme}://${it.authority}" }
        title = intent.getStringExtra(EXTRA_NAME) ?: getString(R.string.app_name)
        pendingSession = safeSession(intent.getStringExtra(EXTRA_SESSION))

        errorView = findViewById(R.id.error)
        web = findViewById(R.id.web)
        web.setBackgroundColor(Color.parseColor("#0F0F12"))
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            textZoom = 100
            setSupportZoom(false)
            builtInZoomControls = false
            loadWithOverviewMode = false
            // Lets the server tell this app apart from browsers in the device list.
            userAgentString = "$userAgentString PadCodingApp"
        }
        // Keep the page (and its connection) running at full priority in the background.
        if (Build.VERSION.SDK_INT >= 26) web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        web.addJavascriptInterface(NativeBridge(this), "PadCodingNative")
        web.webViewClient = object : WebViewClient() {
            // Server pages stay in the app; any other link (e.g. Claude Code's login URL)
            // opens in the system browser.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if ("${u.scheme}://${u.authority}" == origin) return false
                if (u.scheme == "http" || u.scheme == "https") {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, u)) }
                }
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    findViewById<TextView>(R.id.error_detail).text = "$origin\n${error.description}"
                    errorView.visibility = View.VISIBLE
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                view.requestFocus()
                pendingSession?.let { id ->
                    if (Uri.parse(url).path == "/") {
                        view.evaluateJavascript("location.hash = '#s=$id'", null)
                        pendingSession = null
                    }
                }
            }
        }

        findViewById<View>(R.id.btn_retry).setOnClickListener {
            errorView.visibility = View.GONE
            web.loadUrl(startUrl)
        }
        findViewById<View>(R.id.btn_close).setOnClickListener { finish() }

        // Back: close the input box / go back to the session list in the page first.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (errorView.visibility == View.VISIBLE) { finish(); return }
                web.evaluateJavascript("window.padcodingBack ? window.padcodingBack() : false") { result ->
                    if (result != "true") finish()
                }
            }
        })

        if (savedInstanceState != null) web.restoreState(savedInstanceState) else web.loadUrl(startUrl)

        Notifier.ensureChannels(this)
        if (Build.VERSION.SDK_INT >= 33 && !Notifier.canPost(this)) {
            askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    // A notification was tapped while this screen already exists.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val url = intent.getStringExtra(EXTRA_URL) ?: return
        val session = safeSession(intent.getStringExtra(EXTRA_SESSION))
        if (url == startUrl) {
            if (session != null) web.evaluateJavascript("location.hash = '#s=$session'", null)
        } else {
            setIntent(intent)
            recreate()
        }
    }

    override fun onStart() {
        super.onStart()
        isVisible = true
        ConnectionService.start(this, startUrl, title.toString())
    }

    override fun onStop() {
        isVisible = false
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
    }

    override fun onPause() {
        web.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        if (isFinishing) ConnectionService.stop(this)
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }
}
