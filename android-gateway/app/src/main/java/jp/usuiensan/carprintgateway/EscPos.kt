package jp.usuiensan.carprintgateway

import android.graphics.Bitmap
import java.io.ByteArrayOutputStream
import java.nio.charset.Charset
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Minimal ESC/POS builder for the TM-T70II (58mm paper).
 * Japanese text is sent as Shift_JIS with FS & (kanji mode) selected.
 */
object EscPos {
    /** Printable columns on 58mm paper with the standard font. */
    const val COLUMNS = 32

    /** Printable dots on 58mm paper. */
    const val WIDTH_DOTS = 384

    private val shiftJis: Charset = Charset.forName("Shift_JIS")

    private fun init(out: ByteArrayOutputStream) {
        out.write(byteArrayOf(0x1B, 0x40)) // ESC @ initialize
        out.write(byteArrayOf(0x1C, 0x26)) // FS & select kanji mode
    }

    private fun finish(out: ByteArrayOutputStream) {
        out.write(byteArrayOf(0x1C, 0x2E)) // FS . cancel kanji mode
        out.write(byteArrayOf(0x1B, 0x64, 0x04)) // ESC d 4: feed 4 lines
        out.write(byteArrayOf(0x1D, 0x56, 0x00)) // GS V 0: full cut
    }

    fun testPrint(): ByteArray {
        val now = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.JAPAN).format(Date())
        val out = ByteArrayOutputStream()
        init(out)
        out.write(byteArrayOf(0x1B, 0x61, 0x01)) // ESC a 1: center
        out.write(byteArrayOf(0x1D, 0x21, 0x11)) // GS ! 0x11: double width/height
        writeText(out, "テスト印刷")
        out.write(0x0A)
        out.write(byteArrayOf(0x1D, 0x21, 0x00)) // GS ! 0: normal size
        writeText(out, "車内レシート印刷ゲートウェイ")
        out.write(0x0A)
        writeText(out, now)
        out.write(0x0A)
        out.write(byteArrayOf(0x1B, 0x61, 0x00)) // ESC a 0: left
        writeText(out, "--------------------------------")
        out.write(0x0A)
        writeText(out, "0123456789 ABCDEFG abcdefg")
        out.write(0x0A)
        writeText(out, "あいうえお アイウエオ 漢字表示")
        out.write(0x0A)
        finish(out)
        return out.toByteArray()
    }

    /** Wrap plain text to [COLUMNS] columns (full-width chars count as 2). */
    fun textToEscPos(text: String): ByteArray {
        val out = ByteArrayOutputStream()
        init(out)
        for (rawLine in text.replace("\r\n", "\n").replace('\r', '\n').split("\n")) {
            for (line in wrapLine(rawLine, COLUMNS)) {
                writeText(out, line)
                out.write(0x0A)
            }
        }
        finish(out)
        return out.toByteArray()
    }

    /**
     * Scale [bitmap] to [WIDTH_DOTS] wide, binarize, and emit GS v 0
     * raster data in horizontal bands.
     */
    fun imageToEscPos(bitmap: Bitmap): ByteArray {
        val scaled = if (bitmap.width == WIDTH_DOTS) {
            bitmap
        } else {
            val height = maxOf(1, (bitmap.height.toLong() * WIDTH_DOTS / bitmap.width).toInt())
            Bitmap.createScaledBitmap(bitmap, WIDTH_DOTS, height, true)
        }
        val width = scaled.width
        val height = scaled.height
        val bytesPerRow = (width + 7) / 8

        // Binarize once into a packed 1bpp buffer (1 = black dot).
        val packed = ByteArray(bytesPerRow * height)
        val rowPixels = IntArray(width)
        for (y in 0 until height) {
            scaled.getPixels(rowPixels, 0, width, 0, y, width, 1)
            for (x in 0 until width) {
                val pixel = rowPixels[x]
                val alpha = (pixel ushr 24) and 0xFF
                val r = (pixel ushr 16) and 0xFF
                val g = (pixel ushr 8) and 0xFF
                val b = pixel and 0xFF
                // Composite over white, then luminance threshold.
                val luminance = (r * 299 + g * 587 + b * 114) / 1000
                val effective = (luminance * alpha + 255 * (255 - alpha)) / 255
                if (effective < 160) {
                    val index = y * bytesPerRow + x / 8
                    packed[index] = (packed[index].toInt() or (0x80 ushr (x % 8))).toByte()
                }
            }
        }
        if (scaled !== bitmap) scaled.recycle()

        val out = ByteArrayOutputStream()
        init(out)
        out.write(byteArrayOf(0x1B, 0x61, 0x01)) // center
        val bandRows = 256
        var y = 0
        while (y < height) {
            val rows = minOf(bandRows, height - y)
            // GS v 0 m xL xH yL yH
            out.write(
                byteArrayOf(
                    0x1D, 0x76, 0x30, 0x00,
                    (bytesPerRow and 0xFF).toByte(), ((bytesPerRow ushr 8) and 0xFF).toByte(),
                    (rows and 0xFF).toByte(), ((rows ushr 8) and 0xFF).toByte()
                )
            )
            out.write(packed, y * bytesPerRow, rows * bytesPerRow)
            y += rows
        }
        out.write(byteArrayOf(0x1B, 0x61, 0x00)) // left
        finish(out)
        return out.toByteArray()
    }

    private fun writeText(out: ByteArrayOutputStream, text: String) {
        out.write(text.toByteArray(shiftJis))
    }

    private fun wrapLine(line: String, columns: Int): List<String> {
        if (line.isEmpty()) return listOf("")
        val result = mutableListOf<String>()
        val current = StringBuilder()
        var currentWidth = 0
        var i = 0
        while (i < line.length) {
            val codePoint = Character.codePointAt(line, i)
            val charCount = Character.charCount(codePoint)
            val w = charWidth(codePoint)
            if (currentWidth + w > columns && current.isNotEmpty()) {
                result.add(current.toString())
                current.setLength(0)
                currentWidth = 0
            }
            current.append(line, i, i + charCount)
            currentWidth += w
            i += charCount
        }
        result.add(current.toString())
        return result
    }

    private fun charWidth(codePoint: Int): Int {
        // Half-width katakana and ASCII are 1 column; most other
        // Japanese / CJK code points are full width (2 columns).
        return when {
            codePoint < 0x80 -> 1
            codePoint in 0xFF61..0xFF9F -> 1 // half-width katakana
            codePoint in 0x1100..0x115F -> 2
            codePoint in 0x2E80..0xA4CF -> 2
            codePoint in 0xAC00..0xD7A3 -> 2
            codePoint in 0xF900..0xFAFF -> 2
            codePoint in 0xFE30..0xFE4F -> 2
            codePoint in 0xFF00..0xFF60 -> 2 // full-width ASCII forms
            codePoint in 0xFFE0..0xFFE6 -> 2
            codePoint in 0x20000..0x2FFFD -> 2
            codePoint in 0x30000..0x3FFFD -> 2
            else -> 1
        }
    }
}
