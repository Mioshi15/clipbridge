package com.clipbridge.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.widget.FrameLayout

class MainActivity : Activity() {

    companion object {
        private const val REQ_PICK_IMAGES = 2001
        private const val REQ_POST_NOTIF = 2002
    }

    private lateinit var container: FrameLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.statusBarColor = Color.parseColor("#0B1120")
        window.navigationBarColor = Color.parseColor("#0B1120")

        container = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0B1120"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        setContentView(container)

        requestNotificationPermissionIfNeeded()
        startClipBridgeForegroundService()
        attachSharedWebView()
    }

    override fun onResume() {
        super.onResume()
        ClipBridgeService.attachActivityContext(this)
        attachSharedWebView()
        ClipBridgeService.notifyWebNativeState()
    }

    override fun onPause() {
        super.onPause()
        // Intentionally do NOT pause WebView or timers so background WebRTC sync stays live
        ClipBridgeService.sharedWebView?.resumeTimers()
    }

    override fun onDestroy() {
        val wv = ClipBridgeService.sharedWebView
        if (wv?.parent === container) {
            container.removeView(wv)
        }
        ClipBridgeService.detachActivityContext(applicationContext)
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val wv = ClipBridgeService.sharedWebView
        if (wv != null && wv.canGoBack()) {
            wv.goBack()
        } else {
            moveTaskToBack(true)
        }
    }

    private fun attachSharedWebView() {
        val wv = ClipBridgeService.getOrCreateWebView(applicationContext)
        ClipBridgeService.attachActivityContext(this)
        val oldParent = wv.parent as? ViewGroup
        if (oldParent != null && oldParent !== container) {
            oldParent.removeView(wv)
        }
        if (wv.parent !== container) {
            container.addView(
                wv,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
            )
        }
    }

    private fun startClipBridgeForegroundService() {
        val intent = Intent(this, ClipBridgeService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIF)
            }
        }
    }

    fun launchImagePicker() {
        val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
            type = "image/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            addCategory(Intent.CATEGORY_OPENABLE)
        }
        startActivityForResult(Intent.createChooser(intent, "Select Photo"), REQ_PICK_IMAGES)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_PICK_IMAGES) {
            val cb = ClipBridgeService.pendingFileCallback
            ClipBridgeService.pendingFileCallback = null
            if (resultCode != RESULT_OK || data == null) {
                cb?.onReceiveValue(null)
                return
            }
            val uris = mutableListOf<Uri>()
            val clipData = data.clipData
            if (clipData != null) {
                for (i in 0 until clipData.itemCount) {
                    clipData.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            } else {
                data.data?.let { uris.add(it) }
            }
            cb?.onReceiveValue(uris.toTypedArray())
        }
    }
}
