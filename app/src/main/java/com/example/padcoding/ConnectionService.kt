package com.example.padcoding

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Keeps the app process (and the terminal page's connection) alive while it is in
 * the background, so "work finished" notifications still arrive. Runs only while
 * a terminal screen exists; closing it stops the service.
 */
class ConnectionService : Service() {
    companion object {
        fun start(ctx: Context, serverUrl: String, serverName: String) {
            val i = Intent(ctx, ConnectionService::class.java)
                .putExtra(TerminalActivity.EXTRA_URL, serverUrl)
                .putExtra(TerminalActivity.EXTRA_NAME, serverName)
            runCatching { ctx.startForegroundService(i) }
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, ConnectionService::class.java))
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val url = intent?.getStringExtra(TerminalActivity.EXTRA_URL) ?: run { stopSelf(); return START_NOT_STICKY }
        val name = intent.getStringExtra(TerminalActivity.EXTRA_NAME) ?: "서버"
        val n = Notifier.connectionNotification(this, url, name)
        runCatching {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(Notifier.CONNECTION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(Notifier.CONNECTION_ID, n)
            }
        }.onFailure { stopSelf() }
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
