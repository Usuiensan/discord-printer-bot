package jp.usuiensan.carprintgateway

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import java.io.IOException

object UsbPrinter {
    const val EPSON_VENDOR_ID = 0x04B8
    const val ACTION_USB_PERMISSION = "jp.usuiensan.carprintgateway.USB_PERMISSION"

    fun usbManager(context: Context): UsbManager =
        context.applicationContext.getSystemService(Context.USB_SERVICE) as UsbManager

    fun findEpsonDevices(context: Context): List<UsbDevice> =
        usbManager(context).deviceList.values
            .filter { it.vendorId == EPSON_VENDOR_ID }
            .sortedBy { it.deviceName }

    fun describe(context: Context, device: UsbDevice): String {
        val manager = usbManager(context)
        val name = try {
            device.productName ?: device.deviceName
        } catch (e: SecurityException) {
            device.deviceName
        }
        val permission = if (manager.hasPermission(device)) "権限あり" else "権限なし"
        return "$name (VID=%04X PID=%04X, %s)".format(device.vendorId, device.productId, permission)
    }

    /**
     * Ask for USB permission. The result is delivered as a broadcast with
     * [ACTION_USB_PERMISSION]; MainActivity registers a receiver for it.
     */
    fun requestPermission(context: Context, device: UsbDevice) {
        val intent = Intent(ACTION_USB_PERMISSION).setPackage(context.packageName)
        // FLAG_MUTABLE is required so the system can fill in the device /
        // permission extras (Android 12+). The intent is package-scoped.
        val pendingIntent = PendingIntent.getBroadcast(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        )
        usbManager(context).requestPermission(device, pendingIntent)
    }

    /** Send raw ESC/POS bytes to the first Epson USB device. Blocking. */
    fun send(context: Context, data: ByteArray) {
        val manager = usbManager(context)
        val device = findEpsonDevices(context).firstOrNull()
            ?: throw IOException("USB接続のEpsonプリンターが見つかりません")
        if (!manager.hasPermission(device)) {
            requestPermission(context, device)
            throw IOException("USB権限がありません。許可ダイアログで許可してから再試行してください")
        }

        var chosenInterface: UsbInterface? = null
        var outEndpoint: UsbEndpoint? = null
        for (i in 0 until device.interfaceCount) {
            val iface = device.getInterface(i)
            for (j in 0 until iface.endpointCount) {
                val endpoint = iface.getEndpoint(j)
                if (endpoint.type == UsbConstants.USB_ENDPOINT_XFER_BULK &&
                    endpoint.direction == UsbConstants.USB_DIR_OUT
                ) {
                    // Prefer a printer-class interface (class 7).
                    if (chosenInterface == null || iface.interfaceClass == UsbConstants.USB_CLASS_PRINTER) {
                        chosenInterface = iface
                        outEndpoint = endpoint
                    }
                }
            }
        }
        val iface = chosenInterface ?: throw IOException("USBバルクOUTエンドポイントが見つかりません")
        val endpoint = outEndpoint ?: throw IOException("USBバルクOUTエンドポイントが見つかりません")

        val connection = manager.openDevice(device)
            ?: throw IOException("USBデバイスを開けませんでした")
        try {
            if (!connection.claimInterface(iface, true)) {
                throw IOException("USBインターフェースを確保できませんでした")
            }
            try {
                var offset = 0
                val chunkSize = 16 * 1024
                while (offset < data.size) {
                    val length = minOf(chunkSize, data.size - offset)
                    val chunk = data.copyOfRange(offset, offset + length)
                    val sent = connection.bulkTransfer(endpoint, chunk, length, 10_000)
                    if (sent < 0) {
                        throw IOException("USB bulk転送に失敗しました (offset=$offset)")
                    }
                    offset += sent
                    if (sent == 0) {
                        throw IOException("USB bulk転送が0バイトで止まりました (offset=$offset)")
                    }
                }
            } finally {
                connection.releaseInterface(iface)
            }
        } finally {
            connection.close()
        }
    }
}
