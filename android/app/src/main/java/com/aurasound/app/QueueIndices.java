package com.aurasound.app;

import java.util.Arrays;

// The native playlist omits unreadable files. Map positions, not song IDs, in both directions.
final class QueueIndices {
    private final int[] original;
    private int size;

    QueueIndices(int length) {
        original = new int[length];
    }

    void include(int index) {
        original[size++] = index;
    }

    int playerIndex(int queueIndex) {
        int index = Arrays.binarySearch(original, 0, size, queueIndex);
        return index < 0 ? -1 : index;
    }

    int queueIndex(int playerIndex) {
        return playerIndex >= 0 && playerIndex < size ? original[playerIndex] : -1;
    }
}
