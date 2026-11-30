package com.everettjf.scriptwidget.core.api

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.URI

class FetchCancellationTest {
    @Test fun cancelledRequestNeverStartsDnsResolution() {
        var resolves = 0
        val fetch = FetchModule { resolves++; emptyList() }
        val failure = runCatching {
            fetch.performCancellable("GET", URI("https://example.com"), emptyMap(), null, 1000, { true }) { true }
        }.exceptionOrNull()
        assertTrue(failure is FetchModule.FetchException)
        assertEquals("[interface:cancelled]", failure?.message)
        assertEquals(0, resolves)
    }

    @Test fun cancellationAfterDnsPreventsConnectionCreation() {
        var cancelled = false
        val fetch = FetchModule {
            cancelled = true
            listOf(InetAddress.getByAddress(byteArrayOf(8, 8, 8, 8)))
        }
        val failure = runCatching {
            fetch.performCancellable("GET", URI("https://example.com"), emptyMap(), null, 1000, { cancelled }) { true }
        }.exceptionOrNull()
        assertTrue(failure is FetchModule.FetchException)
        assertEquals("[interface:cancelled]", failure?.message)
    }
}
