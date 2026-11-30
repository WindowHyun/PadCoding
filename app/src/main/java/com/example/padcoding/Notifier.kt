package com.example.padcoding

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

object Notifier {
    const val CH_ALERTS = "alerts"
    const val CH_CONNECTION = "connection"
    const val CONNECTION_ID = 1

    fun ensureChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CH_ALERTS, "작업 알림", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Claude Code가 작업을 마치거나 입력을 기다릴 때"
            }
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_CONNECTION, "연결 유지", NotificationManager.IMPORTANCE_LOW).apply {
                description = "앱이 백그라운드에 있어도 알림을 받기 위해 연결을 유지합니다"
            }
        )
    }

    fun canPost(ctx: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    /** Opens the terminal for [serverUrl], optionally jumping to a session. */
    fun openIntent(ctx: Context, serverUrl: String, sessionId: String?, requestCode: Int): PendingIntent {
        val intent = Intent(ctx, TerminalActivity::class.java)
            .putExtra(TerminalActivity.EXTRA_URL, serverUrl)
            .putExtra(TerminalActivity.EXTRA_SESSION, sessionId)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(
            ctx, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    fun showAlert(ctx: Context, serverUrl: String, title: String, body: String, sessionId: String) {
        // While the terminal is on screen the page shows its own toast.
        if (TerminalActivity.isVisible || !canPost(ctx)) return
        ensureChannels(ctx)
        // On the lock screen only a generic line shows; the text from the terminal needs an unlocked device.
        val publicVersion = NotificationCompat.Builder(ctx, CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_terminal)
            .setContentTitle(ctx.getString(R.string.notif_public_title))
            .setContentText(ctx.getString(R.string.notif_public_text))
            .build()
        val n = NotificationCompat.Builder(ctx, CH_ALERTS)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setSmallIcon(R.drawable.ic_stat_terminal)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setContentIntent(openIntent(ctx, serverUrl, sessionId, sessionId.hashCode()))
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify(sessionId.hashCode(), n)
    }

    fun connectionNotification(ctx: Context, serverUrl: String, serverName: String): Notification {
        ensureChannels(ctx)
        return NotificationCompat.Builder(ctx, CH_CONNECTION)
            .setSmallIcon(R.drawable.ic_stat_terminal)
            .setContentTitle("$serverName 에 연결됨")
            .setContentText("작업이 끝나거나 입력이 필요하면 알려드려요")
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent(ctx, serverUrl, null, 0))
            .build()
    }
}
