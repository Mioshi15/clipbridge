package com.clipbridge.app

import android.accessibilityservice.AccessibilityService
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.view.accessibility.AccessibilityEvent

/**
 * Optional zero-snooping AccessibilityService that grants Android's OS-level
 * exemption for background ClipboardManager.setPrimaryClip() on strict One UI builds.
 */
class ClipBridgeAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile
        var instance: ClipBridgeAccessibilityService? = null
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // No screen or event reading needed
    }

    override fun onInterrupt() {}

    override fun onUnbind(intent: Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    fun writeClipFromBackground(clip: ClipData): Boolean {
        return try {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(clip)
            true
        } catch (_: Throwable) {
            false
        }
    }
}
