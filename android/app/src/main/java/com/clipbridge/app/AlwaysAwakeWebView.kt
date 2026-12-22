package com.clipbridge.app

import android.content.Context
import android.view.View
import android.webkit.WebView

/**
 * Keeps Chromium's WebRTC DataChannel, WebSockets, and timers active
 * even when MainActivity is minimized behind full-screen Samsung Notes.
 */
class AlwaysAwakeWebView(context: Context) : WebView(context) {

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(View.VISIBLE)
    }

    override fun onVisibilityChanged(changedView: View, visibility: Int) {
        super.onVisibilityChanged(changedView, View.VISIBLE)
    }
}
