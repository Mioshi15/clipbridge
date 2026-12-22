package com.clipbridge.app

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/**
 * Serves received clipboard PNG images via content:// URIs so Samsung Notes,
 * Samsung Keyboard (HoneyBoard), Goodnotes, and Google Docs can paste directly.
 */
class ClipContentProvider : ContentProvider() {

    companion object {
        const val AUTHORITY = "com.clipbridge.app.clips"
    }

    override fun onCreate(): Boolean = true

    private fun resolveClipFile(uri: Uri): File? {
        val ctx = context ?: return null
        val rawName = uri.lastPathSegment ?: return null
        val safeName = rawName.replace(Regex("[^A-Za-z0-9._-]"), "")
        if (safeName.isEmpty() || !safeName.endsWith(".png")) return null
        val dir = File(ctx.cacheDir, "clips")
        val file = File(dir, safeName)
        return if (file.exists() && file.isFile) file else null
    }

    override fun getType(uri: Uri): String = "image/png"

    override fun getStreamTypes(uri: Uri, mimeTypeFilter: String): Array<String> =
        arrayOf("image/png")

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?
    ): Cursor? {
        val file = resolveClipFile(uri) ?: return null
        val cols = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        val cursor = MatrixCursor(cols, 1)
        val row = Array<Any?>(cols.size) { i ->
            when (cols[i]) {
                OpenableColumns.DISPLAY_NAME -> file.name
                OpenableColumns.SIZE -> file.length()
                "mime_type" -> "image/png"
                else -> null
            }
        }
        cursor.addRow(row)
        return cursor
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val file = resolveClipFile(uri)
            ?: throw FileNotFoundException("Clip not found for $uri")
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?
    ): Int = 0
}
