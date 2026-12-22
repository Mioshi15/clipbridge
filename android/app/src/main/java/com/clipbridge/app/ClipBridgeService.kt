package com.clipbridge.app

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.MutableContextWrapper
import android.content.pm.ServiceInfo
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.Settings
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import java.io.File
import java.lang.ref.WeakReference

class ClipBridgeService : Service() {

    companion object {
        private const val CHANNEL_BG = "clipbridge_bg_service"
        private const val CHANNEL_ALERT = "clipbridge_clip_alert"
        private const val NOTIF_ID = 1001
        private const val ALERT_NOTIF_ID = 1002
        const val ACTION_STOP = "com.clipbridge.app.ACTION_STOP"
        const val ACTION_COPY_LATEST = "com.clipbridge.app.ACTION_COPY_LATEST"
        private const val WEB_APP_URL = "https://mioshi15.github.io/clipbridge/"

        private var mutableContext: MutableContextWrapper? = null
        var sharedWebView: AlwaysAwakeWebView? = null
            private set

        var currentActivity: WeakReference<MainActivity>? = null
        var pendingFileCallback: ValueCallback<Array<Uri>>? = null
        private var latestPendingClip: ClipData? = null

        var currentRoomLabel: String = "------"
        var currentStatusLabel: String = "Listening in background"
        var serviceRef: WeakReference<ClipBridgeService>? = null

        @SuppressLint("SetJavaScriptEnabled")
        fun getOrCreateWebView(appContext: Context): AlwaysAwakeWebView {
            sharedWebView?.let { return it }

            val wrapper = MutableContextWrapper(appContext.applicationContext)
            mutableContext = wrapper
            val wv = AlwaysAwakeWebView(wrapper)

            wv.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                cacheMode = WebSettings.LOAD_DEFAULT
                allowFileAccess = false
                allowContentAccess = true
            }

            wv.webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    notifyWebNativeState()
                }
            }

            wv.webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    val act = currentActivity?.get()
                    if (act == null) {
                        filePathCallback?.onReceiveValue(null)
                        return false
                    }
                    pendingFileCallback?.onReceiveValue(null)
                    pendingFileCallback = filePathCallback
                    act.launchImagePicker()
                    return true
                }
            }

            wv.addJavascriptInterface(NativeJsBridge(appContext.applicationContext), "ClipBridgeNative")
            wv.loadUrl(WEB_APP_URL)
            wv.resumeTimers()
            sharedWebView = wv
            return wv
        }

        fun attachActivityContext(activity: MainActivity) {
            currentActivity = WeakReference(activity)
            mutableContext?.baseContext = activity
            sharedWebView?.resumeTimers()
        }

        fun detachActivityContext(appContext: Context) {
            mutableContext?.baseContext = appContext.applicationContext
            sharedWebView?.resumeTimers()
        }

        fun notifyWebNativeState() {
            val wv = sharedWebView ?: return
            wv.post {
                wv.evaluateJavascript(
                    "window.onClipBridgeNativeUpdate && window.onClipBridgeNativeUpdate();",
                    null
                )
            }
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onCreate() {
        super.onCreate()
        serviceRef = WeakReference(this)
        createNotificationChannels()
        startInForeground()
        acquireLocks()
        getOrCreateWebView(applicationContext)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_COPY_LATEST -> {
                latestPendingClip?.let { clip ->
                    writeClipNow(applicationContext, clip, isImage = true, showFallbackNotif = false)
                }
            }
        }
        startInForeground()
        sharedWebView?.resumeTimers()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        releaseLocks()
        serviceRef = null
        super.onDestroy()
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val bgChannel = NotificationChannel(
                CHANNEL_BG,
                "ClipBridge Background Listener",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps ClipBridge awake while you take notes in Samsung Notes"
                setShowBadge(false)
            }
            val alertChannel = NotificationChannel(
                CHANNEL_ALERT,
                "ClipBridge Incoming Clips",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Tap-to-copy fallback if background clipboard access is restricted"
            }
            nm.createNotificationChannel(bgChannel)
            nm.createNotificationChannel(alertChannel)
        }
    }

    private fun buildForegroundNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, ClipBridgeService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this,
            1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_BG)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }

        return builder
            .setSmallIcon(android.R.drawable.ic_menu_edit)
            .setContentTitle("ClipBridge • Room $currentRoomLabel")
            .setContentText(currentStatusLabel)
            .setContentIntent(openPending)
            .setOngoing(true)
            .addAction(
                Notification.Action.Builder(
                    null,
                    "Stop",
                    stopPending
                ).build()
            )
            .build()
    }

    private fun startInForeground() {
        val notif = buildForegroundNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    fun refreshNotification() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID, buildForegroundNotification())
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireLocks() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ClipBridge::SyncWakeLock").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Throwable) {}

        try {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm.createWifiLock(mode, "ClipBridge::SyncWifiLock").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Throwable) {}
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Throwable) {}
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Throwable) {}
    }

    private class NativeJsBridge(private val appContext: Context) {
        private val mainHandler = Handler(Looper.getMainLooper())

        @JavascriptInterface
        fun isNativeAndroid(): Boolean = true

        @JavascriptInterface
        fun isIgnoringBatteryOptimizations(): Boolean {
            val pm = appContext.getSystemService(Context.POWER_SERVICE) as PowerManager
            return pm.isIgnoringBatteryOptimizations(appContext.packageName)
        }

        @JavascriptInterface
        fun requestBatteryExemption() {
            try {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:${appContext.packageName}")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                appContext.startActivity(intent)
            } catch (_: Throwable) {
                try {
                    val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    appContext.startActivity(fallback)
                } catch (_: Throwable) {}
            }
        }

        @JavascriptInterface
        fun isAccessibilityEnabled(): Boolean {
            if (ClipBridgeAccessibilityService.instance != null) return true
            val enabled = Settings.Secure.getString(
                appContext.contentResolver,
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
            ) ?: return false
            return enabled.contains(appContext.packageName)
        }

        @JavascriptInterface
        fun openAccessibilitySettings() {
            try {
                val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                appContext.startActivity(intent)
                mainHandler.post {
                    Toast.makeText(
                        appContext,
                        "Turn ON 'ClipBridge Background Clipboard' for hands-free background paste",
                        Toast.LENGTH_LONG
                    ).show()
                }
            } catch (_: Throwable) {}
        }

        @JavascriptInterface
        fun onRoomChanged(room: String) {
            currentRoomLabel = room
            mainHandler.post { serviceRef?.get()?.refreshNotification() }
        }

        @JavascriptInterface
        fun onStatusChanged(status: String) {
            currentStatusLabel = status
            mainHandler.post { serviceRef?.get()?.refreshNotification() }
        }

        @JavascriptInterface
        fun copyText(text: String) {
            mainHandler.post {
                val clip = ClipData.newPlainText("ClipBridge", text)
                latestPendingClip = clip
                writeClipNow(appContext, clip, isImage = false, showFallbackNotif = true)
            }
        }

        @JavascriptInterface
        fun copyImagePngBase64(dataUrlOrB64: String) {
            try {
                val commaIdx = dataUrlOrB64.indexOf(',')
                val cleanB64 = if (commaIdx >= 0) dataUrlOrB64.substring(commaIdx + 1) else dataUrlOrB64
                val bytes = Base64.decode(cleanB64, Base64.DEFAULT)

                val clipsDir = File(appContext.cacheDir, "clips")
                if (!clipsDir.exists()) clipsDir.mkdirs()

                val fileName = "clip_${System.currentTimeMillis()}.png"
                val outFile = File(clipsDir, fileName)
                outFile.writeBytes(bytes)

                // Prune older cached clips (keep newest 5)
                clipsDir.listFiles()
                    ?.sortedByDescending { it.lastModified() }
                    ?.drop(5)
                    ?.forEach { runCatching { it.delete() } }

                val uri = Uri.parse("content://${ClipContentProvider.AUTHORITY}/$fileName")
                mainHandler.post {
                    val clip = ClipData.newUri(appContext.contentResolver, "ClipBridge Photo", uri)
                    latestPendingClip = clip
                    writeClipNow(appContext, clip, isImage = true, showFallbackNotif = true)
                }
            } catch (e: Throwable) {
                mainHandler.post {
                    Toast.makeText(appContext, "Clipboard decode error: ${e.message}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }
}

private fun writeClipNow(
    appContext: Context,
    clip: ClipData,
    isImage: Boolean,
    showFallbackNotif: Boolean
) {
    // 1. Prefer AccessibilityService context if enabled (100% whitelisted by Android in background)
    var succeeded = ClipBridgeAccessibilityService.instance?.writeClipFromBackground(clip) == true

    // 2. Otherwise write directly via application ClipboardManager
    if (!succeeded) {
        succeeded = try {
            val cm = appContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(clip)
            true
        } catch (_: Throwable) {
            false
        }
    }

    vibrateBrief(appContext)

    if (succeeded) {
        val label = if (isImage) "📋 Photo on clipboard! Paste in Notes" else "📋 Text copied to clipboard!"
        Toast.makeText(appContext, label, Toast.LENGTH_SHORT).show()
    } else if (showFallbackNotif) {
        // Fallback heads-up notification if One UI blocked background write before Accessibility was enabled
        val openIntent = Intent(appContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pending = PendingIntent.getActivity(
            appContext,
            99,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val nm = appContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(appContext, "clipbridge_clip_alert")
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(appContext)
        }
        nm.notify(
            1002,
            builder
                .setSmallIcon(android.R.drawable.ic_menu_gallery)
                .setContentTitle("Photo arrived from iPhone")
                .setContentText("Enable ClipBridge Background Clipboard once for auto-paste")
                .setContentIntent(pending)
                .setAutoCancel(true)
                .build()
        )
    }
}

private fun vibrateBrief(context: Context) {
    try {
        val vib = context.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vib.vibrate(VibrationEffect.createOneShot(35, VibrationEffect.DEFAULT_AMPLITUDE))
        } else {
            @Suppress("DEPRECATION")
            vib.vibrate(35)
        }
    } catch (_: Throwable) {}
}
