package com.bailan766.relaydesk.bg

import android.content.Context
import com.bailan766.relaydesk.RelayVpnService
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Build
import android.util.Log
import io.nekohasekai.libbox.BridgeOptions
import io.nekohasekai.libbox.BridgeSession
import io.nekohasekai.libbox.ConnectionOwner
import io.nekohasekai.libbox.InterfaceUpdateListener
import io.nekohasekai.libbox.Libbox
import io.nekohasekai.libbox.LocalDNSTransport
import io.nekohasekai.libbox.NeighborUpdateListener
import io.nekohasekai.libbox.NetworkInterface
import io.nekohasekai.libbox.NetworkInterfaceIterator
import io.nekohasekai.libbox.Notification
import io.nekohasekai.libbox.PlatformInterface
import io.nekohasekai.libbox.PlatformUser
import io.nekohasekai.libbox.ShellSession
import io.nekohasekai.libbox.StringIterator
import io.nekohasekai.libbox.TunOptions
import io.nekohasekai.libbox.WIFIState
import java.net.NetworkInterface as JavaNetworkInterface

/**
 * libbox PlatformInterface 实现：安卓侧只负责 VpnService 建 TUN、protect
 * 出站 socket、报告默认网络接口，其余能力（shell/bridge/tailscale）不支持。
 */
class RelayPlatform(private val service: RelayVpnService) : PlatformInterface {

    override fun usePlatformAutoDetectInterfaceControl(): Boolean = true

    override fun autoDetectInterfaceControl(fd: Int) {
        if (!service.protect(fd)) Log.w(TAG, "protect($fd) failed")
    }

    override fun openTun(options: TunOptions): Int {
        check(VpnService.prepare(service) == null) { "missing vpn permission" }
        val builder = service.Builder()
            .setSession("RelayDesk")
            .setMtu(options.mtu)
            .setBlocking(false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) builder.setMetered(false)

        val inet4 = options.inet4Address
        var has4 = false
        while (inet4.hasNext()) {
            val a = inet4.next(); builder.addAddress(a.address(), a.prefix()); has4 = true
        }
        val inet6 = options.inet6Address
        var has6 = false
        while (inet6.hasNext()) {
            val a = inet6.next(); builder.addAddress(a.address(), a.prefix()); has6 = true
        }

        if (options.autoRoute) {
            if (options.dnsMode.value != Libbox.DNSModeDisabled) {
                val dns = options.dnsServerAddress
                while (dns.hasNext()) builder.addDnsServer(dns.next())
            }
            val routes4 = options.inet4RouteRange
            var routed4 = false
            while (routes4.hasNext()) {
                val r = routes4.next(); builder.addRoute(r.address(), r.prefix()); routed4 = true
            }
            if (!routed4 && has4) builder.addRoute("0.0.0.0", 0)
            val routes6 = options.inet6RouteRange
            var routed6 = false
            while (routes6.hasNext()) {
                val r = routes6.next(); builder.addRoute(r.address(), r.prefix()); routed6 = true
            }
            if (!routed6 && has6) builder.addRoute("::", 0)

            val include = options.includePackage
            while (include.hasNext()) {
                runCatching { builder.addAllowedApplication(include.next()) }
            }
            val exclude = options.excludePackage
            while (exclude.hasNext()) {
                runCatching { builder.addDisallowedApplication(exclude.next()) }
            }
            // 自身流量不进 TUN，避免内核出站回环
            runCatching { builder.addDisallowedApplication(service.packageName) }
        }

        val pfd = builder.establish() ?: error("VpnService.Builder.establish() returned null")
        service.tunFd = pfd
        return pfd.fd
    }

    override fun startDefaultInterfaceMonitor(listener: InterfaceUpdateListener) {
        service.startNetworkMonitor(listener)
    }

    override fun closeDefaultInterfaceMonitor(listener: InterfaceUpdateListener) {
        service.stopNetworkMonitor()
    }

    override fun getInterfaces(): NetworkInterfaceIterator {
        val cm = service.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val list = mutableListOf<NetworkInterface>()
        for (network in cm.allNetworks) {
            val caps = cm.getNetworkCapabilities(network) ?: continue
            val link: LinkProperties = cm.getLinkProperties(network) ?: continue
            val name = link.interfaceName ?: continue
            val javaIf = runCatching { JavaNetworkInterface.getByName(name) }.getOrNull()
            val item = NetworkInterface().apply {
                setName(name)
                setIndex(javaIf?.index ?: 0)
                setMTU(runCatching { javaIf?.mtu ?: 1500 }.getOrDefault(1500))
                setType(
                    when {
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> Libbox.InterfaceTypeWIFI
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> Libbox.InterfaceTypeCellular
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> Libbox.InterfaceTypeEthernet
                        else -> Libbox.InterfaceTypeOther
                    }
                )
                setMetered(!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
                setAddresses(StringList(link.linkAddresses.map { it.toString() }))
                setDNSServer(StringList(link.dnsServers.mapNotNull { it.hostAddress }))
            }
            list.add(item)
        }
        val iterator = list.iterator()
        return object : NetworkInterfaceIterator {
            override fun hasNext(): Boolean = iterator.hasNext()
            override fun next(): NetworkInterface = iterator.next()
        }
    }

    override fun findConnectionOwner(
        ipProtocol: Int, sourceAddress: String, sourcePort: Int,
        destinationAddress: String, destinationPort: Int,
    ): ConnectionOwner {
        val cm = service.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val uid = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            runCatching {
                cm.getConnectionOwnerUid(
                    ipProtocol,
                    java.net.InetSocketAddress(sourceAddress, sourcePort),
                    java.net.InetSocketAddress(destinationAddress, destinationPort),
                )
            }.getOrDefault(-1)
        } else -1
        return ConnectionOwner().apply {
            setUserId(uid)
            if (uid >= 0) {
                val pm = service.packageManager
                val pkgs = pm.getPackagesForUid(uid)
                if (!pkgs.isNullOrEmpty()) {
                    setUserName(pkgs[0])
                    setProcessPath(pkgs[0])
                    runCatching {
                        val info = pm.getApplicationInfo(pkgs[0], PackageManager.GET_META_DATA)
                        setProcessPath(info.sourceDir)
                    }
                }
            }
        }
    }

    override fun readWIFIState(): WIFIState = WIFIState("", "")
    override fun localDNSTransport(): LocalDNSTransport? = null
    override fun clearDNSCache() {}
    override fun underNetworkExtension(): Boolean = false
    override fun underAppStore(): Boolean = false
    override fun includeAllNetworks(): Boolean = false
    override fun registerMyInterface(name: String) {}
    override fun tailscaleHostname(): String = ""
    override fun sendNotification(notification: Notification) {}
    override fun cancelNotification(identifier: String, typeID: Int) {}

    override fun usePlatformShell(): Boolean = false
    override fun checkPlatformShell() { throw UnsupportedOperationException("shell not supported") }
    override fun openShellSession(
        user: PlatformUser, command: String, environ: StringIterator,
        term: String, columns: Int, rows: Int,
    ): ShellSession = throw UnsupportedOperationException("shell not supported")
    override fun lookupUser(username: String): PlatformUser =
        throw UnsupportedOperationException("lookupUser not supported")
    override fun lookupSFTPServer(): String =
        throw UnsupportedOperationException("sftp not supported")
    override fun readSystemSSHHostKey(): String = ""

    override fun usePlatformBridge(): Boolean = false
    override fun createBridge(options: BridgeOptions): BridgeSession =
        throw UnsupportedOperationException("bridge not supported")

    override fun startNeighborMonitor(listener: NeighborUpdateListener) {}
    override fun closeNeighborMonitor(listener: NeighborUpdateListener) {}

    companion object { private const val TAG = "RelayPlatform" }
}

class StringList(private val items: List<String>) : StringIterator {
    private var index = 0
    override fun hasNext(): Boolean = index < items.size
    override fun len(): Int = items.size
    override fun next(): String = items[index++]
}
