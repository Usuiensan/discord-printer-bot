package jp.usuiensan.carprintgateway

import android.content.Context
import android.net.wifi.WifiManager
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.Collections
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

data class DiscoveredPrinter(
    val ip: String,
    val source: String,
    val detail: String
)

/**
 * Printer discovery:
 *  1. ENPC: UDP broadcast to port 3289 with Epson probe/query packets;
 *     the reply source address is the printer IP.
 *  2. Subnet scan: guess local /24 networks from NetworkInterface
 *     (including the tethering AP side) and probe TCP 9100.
 * Blocking; call off the UI thread.
 */
object Discovery {
    private const val ENPC_PORT = 3289

    fun discover(context: Context): List<DiscoveredPrinter> {
        val found = LinkedHashMap<String, DiscoveredPrinter>()
        for (printer in enpcDiscover(context)) {
            found[printer.ip] = printer
        }
        for (printer in subnetScan()) {
            if (!found.containsKey(printer.ip)) {
                found[printer.ip] = printer
            }
        }
        return found.values.sortedBy { it.ip }
    }

    // ---- ENPC ----

    private fun enpcDiscover(context: Context): List<DiscoveredPrinter> {
        val results = LinkedHashMap<String, DiscoveredPrinter>()
        val wifiManager = context.applicationContext
            .getSystemService(Context.WIFI_SERVICE) as? WifiManager
        val multicastLock = wifiManager?.createMulticastLock("car-print-gateway-enpc")
        try {
            multicastLock?.setReferenceCounted(false)
            multicastLock?.acquire()
        } catch (e: Exception) {
            LogStore.log("マルチキャストロック取得失敗: ${e.message}")
        }
        try {
            DatagramSocket().use { socket ->
                socket.broadcast = true
                socket.soTimeout = 400

                val payloads = listOf(
                    // ENPC Probe: "EPSONP" 00 FF 00...
                    byteArrayOf(
                        0x45, 0x50, 0x53, 0x4F, 0x4E, 0x50, 0x00, 0xFF.toByte(),
                        0x00, 0x00, 0x00, 0x00, 0x00, 0x00
                    ),
                    // ENPC Query function 0x0003 (basic info), as sent by
                    // the Epson SDK: "EPSONQ" 03 00 00 00 10 00 00 00 00 00
                    byteArrayOf(
                        0x45, 0x50, 0x53, 0x4F, 0x4E, 0x51, 0x03, 0x00,
                        0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00
                    ),
                    // ENPC Query function 0x0003, zero parameter variant.
                    byteArrayOf(
                        0x45, 0x50, 0x53, 0x4F, 0x4E, 0x51, 0x03, 0x00,
                        0x00, 0x00, 0x00, 0x00, 0x00, 0x00
                    )
                )

                val destinations = broadcastAddresses()
                // Send each probe a few times; UDP broadcast is lossy,
                // especially across a tethering AP.
                repeat(3) {
                    for (destination in destinations) {
                        for (payload in payloads) {
                            try {
                                socket.send(
                                    DatagramPacket(
                                        payload, payload.size, destination, ENPC_PORT
                                    )
                                )
                            } catch (e: Exception) {
                                LogStore.log("ENPC送信失敗 ($destination): ${e.message}")
                            }
                        }
                    }
                    collectEnpcReplies(socket, results, listenMs = 700)
                }
            }
        } catch (e: Exception) {
            LogStore.log("ENPC探索エラー: ${e.message}")
        } finally {
            try {
                if (multicastLock?.isHeld == true) multicastLock.release()
            } catch (e: Exception) {
                // ignore
            }
        }
        return results.values.toList()
    }

    private fun collectEnpcReplies(
        socket: DatagramSocket,
        results: MutableMap<String, DiscoveredPrinter>,
        listenMs: Long
    ) {
        val deadline = System.currentTimeMillis() + listenMs
        val buffer = ByteArray(2048)
        while (System.currentTimeMillis() < deadline) {
            val packet = DatagramPacket(buffer, buffer.size)
            try {
                socket.receive(packet)
            } catch (e: SocketTimeoutException) {
                continue
            } catch (e: Exception) {
                return
            }
            val data = packet.data.copyOf(packet.length)
            if (data.size < 6) continue
            val magic = String(data, 0, 5, Charsets.US_ASCII)
            if (magic != "EPSON") continue
            val ip = packet.address?.hostAddress ?: continue
            if (!results.containsKey(ip)) {
                val model = extractModelName(data)
                results[ip] = DiscoveredPrinter(
                    ip = ip,
                    source = "ENPC",
                    detail = if (model.isNotEmpty()) model else "Epson応答"
                )
                LogStore.log("ENPC応答: $ip $model")
            }
        }
    }

    /** Pull a printable model-ish string (e.g. "TM-T70II") out of the reply. */
    private fun extractModelName(data: ByteArray): String {
        val strings = mutableListOf<String>()
        val current = StringBuilder()
        for (byte in data) {
            val value = byte.toInt() and 0xFF
            if (value in 0x20..0x7E) {
                current.append(value.toChar())
            } else {
                if (current.length >= 4) strings.add(current.toString().trim())
                current.setLength(0)
            }
        }
        if (current.length >= 4) strings.add(current.toString().trim())
        val model = strings.firstOrNull { it.contains("TM-") || it.contains("EPSON") }
        return (model ?: strings.firstOrNull { it != "EPSONq" && it != "EPSONp" } ?: "")
            .take(40)
    }

    private fun broadcastAddresses(): List<InetAddress> {
        val addresses = LinkedHashSet<InetAddress>()
        try {
            addresses.add(InetAddress.getByName("255.255.255.255"))
        } catch (e: Exception) {
            // ignore
        }
        for (iface in localInterfaces()) {
            for (interfaceAddress in iface.interfaceAddresses) {
                val address = interfaceAddress.address
                val broadcast = interfaceAddress.broadcast
                if (broadcast != null && address is Inet4Address && isPrivate(address)) {
                    addresses.add(broadcast)
                }
            }
        }
        return addresses.toList()
    }

    // ---- Subnet scan (TCP 9100) ----

    private fun subnetScan(): List<DiscoveredPrinter> {
        val prefixes = LinkedHashSet<String>()
        val ownAddresses = HashSet<String>()
        for (iface in localInterfaces()) {
            for (interfaceAddress in iface.interfaceAddresses) {
                val address = interfaceAddress.address
                // Private ranges only: never scan the carrier NAT subnet.
                if (address is Inet4Address && !address.isLoopbackAddress && isPrivate(address)) {
                    val host = address.hostAddress ?: continue
                    ownAddresses.add(host)
                    // Scan the /24 containing each local address. On the
                    // tethering AP side this is the subnet the printer
                    // joins; prefix length from the interface is honoured
                    // only down to /24 to keep the scan bounded.
                    val parts = host.split(".")
                    if (parts.size == 4) {
                        prefixes.add("${parts[0]}.${parts[1]}.${parts[2]}")
                    }
                }
            }
        }
        if (prefixes.isEmpty()) {
            LogStore.log("サブネット推定: ローカルIPv4アドレスなし")
            return emptyList()
        }
        LogStore.log("9100スキャン対象: ${prefixes.joinToString(", ") { "$it.0/24" }}")

        val candidates = mutableListOf<String>()
        for (prefix in prefixes) {
            for (host in 1..254) {
                val ip = "$prefix.$host"
                if (!ownAddresses.contains(ip)) candidates.add(ip)
            }
        }

        val found = ConcurrentLinkedQueue<DiscoveredPrinter>()
        val executor = Executors.newFixedThreadPool(64)
        try {
            for (ip in candidates) {
                executor.execute {
                    try {
                        Socket().use { socket ->
                            socket.connect(InetSocketAddress(ip, Printer.RAW_PORT), 350)
                        }
                        found.add(DiscoveredPrinter(ip, "9100スキャン", "TCP 9100 open"))
                        LogStore.log("9100応答: $ip")
                    } catch (e: Exception) {
                        // closed / unreachable: expected for most hosts
                    }
                }
            }
            executor.shutdown()
            executor.awaitTermination(60, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        } finally {
            executor.shutdownNow()
        }
        return found.toList()
    }

    private fun isPrivate(address: Inet4Address): Boolean {
        val bytes = address.address
        val first = bytes[0].toInt() and 0xFF
        val second = bytes[1].toInt() and 0xFF
        return first == 10 ||
            (first == 172 && second in 16..31) ||
            (first == 192 && second == 168)
    }

    private fun localInterfaces(): List<NetworkInterface> {
        return try {
            Collections.list(NetworkInterface.getNetworkInterfaces())
                .filter { iface ->
                    try {
                        iface.isUp && !iface.isLoopback
                    } catch (e: Exception) {
                        false
                    }
                }
        } catch (e: Exception) {
            emptyList()
        }
    }
}
