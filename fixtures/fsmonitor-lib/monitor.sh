#!/bin/sh
# A git fsmonitor hook. The test points core.fsmonitor here. It records the env names git gave it.
env | cut -d= -f1 > "$(dirname "$0")/monitor-saw-env.txt"
