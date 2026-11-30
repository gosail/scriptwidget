package com.everettjf.scriptwidget.core

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.everettjf.scriptwidget.core.api.StorageFileLock
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class StorageFileLockTest {
    @Test fun refusesIndependentHandleAndReleasesAfterFailure() {
        val dir = File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, "storage-lock-" + UUID.randomUUID())
        assertTrue(dir.mkdirs())
        try {
            val data = File(dir, "test.json")
            RandomAccessFile(File(dir, "test.json.lock"), "rw").use { handle ->
                val held = handle.channel.lock()
                try {
                    var denied = false
                    try { StorageFileLock.withLock(data) { fail("Entered an externally locked transaction") } }
                    catch (e: IllegalStateException) { denied = e.message == "[storage:lock_timeout]" }
                    assertTrue(denied)
                } finally { held.release() }
            }
            try { StorageFileLock.withLock(data) { error("body failed") } }
            catch (_: IllegalStateException) {}
            assertEquals("ok", StorageFileLock.withLock(data) { "ok" })
        } finally { dir.deleteRecursively() }
    }
}
