package com.aurasound.app;

import static org.junit.Assert.assertEquals;
import org.junit.Test;

public class QueueIndicesTest {
    @Test
    public void duplicateOccurrencesKeepTheirSlotsWhenFilesAreSkipped() {
        // A, missing, B, A, missing, B -> A, B, A, B
        QueueIndices indices = new QueueIndices(6);
        int[] playable = {0, 2, 3, 5};
        for (int i : playable) indices.include(i);
        for (int i = 0; i < playable.length; i++) {
            assertEquals(i, indices.playerIndex(playable[i]));
            assertEquals(playable[i], indices.queueIndex(i));
        }
        assertEquals(-1, indices.playerIndex(1));
        assertEquals(-1, indices.playerIndex(4));
        assertEquals(-1, indices.queueIndex(4));
        assertEquals(-1, indices.queueIndex(-1));
    }
}
