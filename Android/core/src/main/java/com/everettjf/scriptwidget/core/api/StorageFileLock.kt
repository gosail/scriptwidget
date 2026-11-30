package com.everettjf.scriptwidget.core.api

import java.io.File
import java.io.RandomAccessFile
import java.nio.channels.FileLock
import java.nio.channels.OverlappingFileLockException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/** All readers and writers use a stable sidecar, never the atomically replaced data file. */
internal object StorageFileLock {
    private val locks = ConcurrentHashMap<String, Any>()
    private const val TIMEOUT_MS = 2000L

    inline fun <T> withLock(file: File, block: () -> T): T {
        val target = file.canonicalFile
        val lockFile = File(target.parentFile, target.name + ".lock")
        synchronized(locks.getOrPut(lockFile.path) { Any() }) {
            val parent = lockFile.parentFile ?: error("[storage:lock_unavailable]")
            check(parent.isDirectory || parent.mkdirs() || parent.isDirectory) { "[storage:lock_unavailable]" }
            RandomAccessFile(lockFile, "rw").use { handle ->
                val lock = acquire(handle)
                try { return block() } finally { lock.release() }
            }
        }
    }

    private fun acquire(handle: RandomAccessFile): FileLock {
        val start = System.nanoTime()
        while (true) {
            val lock = try { handle.channel.tryLock() } catch (_: OverlappingFileLockException) { null }
            if (lock != null) return lock
            check(System.nanoTime() - start < TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS)) { "[storage:lock_timeout]" }
            Thread.sleep(20)
        }
    }
}
