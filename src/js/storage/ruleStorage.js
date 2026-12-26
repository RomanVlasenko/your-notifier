// Storage operation queue to prevent race conditions
var storageQueue = {
    _queue: Promise.resolve(),
    _syncListenerPaused: false,

    // Queue a storage operation to run sequentially
    enqueue: function(operation) {
        var result = this._queue
            .then(function() {
                return operation();
            })
            .catch(function(err) {
                console.error('[StorageQueue] Operation failed:', err);
                throw err;
            });
        // The caller gets the failure, but the next operation must still run
        this._queue = result.catch(function() {});
        return result;
    },

    // Pause sync listener during batch operations
    pauseSyncListener: function() {
        this._syncListenerPaused = true;
    },

    resumeSyncListener: function() {
        this._syncListenerPaused = false;
    },

    isSyncListenerPaused: function() {
        return this._syncListenerPaused;
    }
};

var ruleStorage = {

    readRule: function (ruleId) {
        return storageQueue.enqueue(function() {
            return Promise.all([ss.readRule(ruleId), sl.readRule(ruleId)])
                .then(function (results) {
                    var syncRule = results[0];
                    var localRule = results[1];
                    return Object.assign({}, syncRule, localRule);
                });
        });
    },

    saveRule: function (rule) {
        return storageQueue.enqueue(function() {
            storageQueue.pauseSyncListener();
            return Promise.all([sl.saveRule(rule), ss.saveRule(rule)])
                .then(function () {
                    return storageUtils.updateRuleKeys([rule.id]);
                })
                .then(function(result) {
                    storageQueue.resumeSyncListener();
                    return result;
                })
                .catch(function(err) {
                    storageQueue.resumeSyncListener();
                    throw err;
                });
        });
    },

    // Updates an existing rule only, so a late write can't bring back a deleted one.
    // Resolves to true if the rule was saved.
    updateRule: function (rule) {
        return storageQueue.enqueue(function() {
            return storageUtils.readRuleKeys().then(function (ruleKeys) {
                if (!_.contains(ruleKeys, rule.id)) {
                    return false;
                }
                storageQueue.pauseSyncListener();
                return Promise.all([sl.saveRule(rule), ss.saveRule(rule)])
                    .then(function() {
                        storageQueue.resumeSyncListener();
                        return true;
                    })
                    .catch(function(err) {
                        storageQueue.resumeSyncListener();
                        throw err;
                    });
            });
        });
    },

    saveRules: function (rules) {
        return storageQueue.enqueue(function() {
            var keys = _.map(rules, function (rule) {
                return rule.id;
            });

            storageQueue.pauseSyncListener();
            return Promise.all([sl.saveRules(rules), ss.saveRules(rules)])
                .then(function () {
                    return storageUtils.updateRuleKeys(keys);
                })
                .then(function(result) {
                    storageQueue.resumeSyncListener();
                    return result;
                })
                .catch(function(err) {
                    storageQueue.resumeSyncListener();
                    throw err;
                });
        });
    },

    deleteRule: function (ruleId) {
        return storageQueue.enqueue(function() {
            storageQueue.pauseSyncListener();
            return Promise.all([ss.deleteRule(ruleId), sl.deleteRule(ruleId)])
                .then(function () {
                    return storageUtils.deleteRuleKey(ruleId);
                })
                .then(function(result) {
                    storageQueue.resumeSyncListener();
                    return result;
                })
                .catch(function(err) {
                    storageQueue.resumeSyncListener();
                    throw err;
                });
        });
    },

    readRules: function () {
        return storageQueue.enqueue(function() {
            return ss.readRules().then(function (syncRules) {
                if (syncRules.length === 0) {
                    return [];
                }
                return sl.readRules().then(function (localRules) {
                    var rules = [];
                    var pairs = _.groupBy(syncRules.concat(localRules), "id");

                    _.each(pairs, function (pair) {
                        var mergedRule = _.reduce(pair, function (ruleMemo, rule) {
                            return Object.assign(ruleMemo, rule);
                        }, {});
                        rules.push(mergedRule);
                    });

                    // A rule without a URL can't be displayed or checked
                    var broken = _.reject(rules, function (rule) {
                        return rule.url;
                    });

                    return ss.deleteBrokenRules(_.pluck(broken, "id")).then(function () {
                        return _.difference(rules, broken);
                    });
                });
            });
        });
    }
};

// Sync rules between chrome instances when changes occur in sync storage
chrome.storage.onChanged.addListener(function (changes, namespace) {
    if (namespace !== "sync") {
        return;
    }

    // Skip if sync listener is paused (we're in the middle of a local operation)
    if (storageQueue.isSyncListenerPaused()) {
        console.log("[SyncListener] Paused, ignoring sync changes from local operation");
        return;
    }

    for (var key in changes) {
        var storageChange = changes[key];

        // Skip ruleKeys - it's an index, not a rule
        if (key === "ruleKeys") {
            continue;
        }

        if (_.isUndefined(storageChange.newValue)) {
            // Rule was deleted on another instance
            console.log("Rule '%s' was deleted from another instance", key);

            // Queue the delete operation to prevent race conditions
            storageQueue.enqueue(function() {
                var ruleKey = key; // Capture key in closure
                return storageUtils.deleteRuleKey(ruleKey)
                    .then(function () {
                        return sl.deleteRule(ruleKey);
                    })
                    .then(function () {
                        chromeAPI.runtime.sendMessage({msg: "refreshList"}, function() {
                            if (chrome.runtime.lastError) {
                                // Ignore - popup may not be open
                            }
                        });
                    });
            });
        } else if (_.isUndefined(storageChange.oldValue)) {
            // Rule was added on another instance - initialize local storage
            console.log("Rule '%s' was added from another instance", key);

            var syncRule = storageChange.newValue;
            // Queue the add operation
            storageQueue.enqueue(function() {
                var ruleKey = key;
                var rule = syncRule;
                return sl.readRule(ruleKey).then(function(localRule) {
                    if (_.isUndefined(localRule) || _.isEmpty(localRule)) {
                        // Initialize local storage with defaults for new synced rule
                        return sl.saveRule({
                            id: rule.id,
                            index: Date.now(),
                            value: "",
                            history: [],
                            lastUpdated: null,
                            attempts: 0,
                            new: false,
                            notify: true,
                            notified: false
                        }).then(function() {
                            chromeAPI.runtime.sendMessage({msg: "refreshList"}, function() {
                                if (chrome.runtime.lastError) {
                                    // Ignore - popup may not be open
                                }
                            });
                        });
                    }
                });
            });
        } else {
            // Rule was modified on another instance - just refresh UI
            console.log("Rule '%s' was modified from another instance", key);

            chromeAPI.runtime.sendMessage({msg: "refreshList"}, function() {
                if (chrome.runtime.lastError) {
                    // Ignore - popup may not be open
                }
            });
        }
    }
});

// Export to YON namespace
YON.storageQueue = storageQueue;
YON.ruleStorage = ruleStorage;
