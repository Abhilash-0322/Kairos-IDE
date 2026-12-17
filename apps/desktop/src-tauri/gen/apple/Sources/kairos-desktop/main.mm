#include "bindings/bindings.h"
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// KAI-094 lane D: a kairos://pair link that cold-launches the app must reach
// tauri-plugin-deep-link. On the scene lifecycle (always, on iOS 27) UIKit
// hands that link to scene:willConnectToSession:options: in
// connectionOptions.URLContexts, and tao 0.37.3 never reads it there; only a
// link that arrives while the app runs (scene:openURLContexts:) becomes
// RunEvent::Opened. Once tao has registered its scene delegate, wrap the
// connect method so it replays the launch links through tao's own
// scene:openURLContexts:, on the next main-queue turn (after tao's setup has
// run). Remove this when tao reads URLContexts itself; a second delivery of
// the same link would only reopen the same pair screen.
static void KairosReplayLaunchLinks(void) {
	[[NSNotificationCenter defaultCenter] addObserverForName:UIApplicationDidFinishLaunchingNotification object:nil queue:nil usingBlock:^(NSNotification *note) {
		Class delegateClass = NSClassFromString(@"TaoSceneDelegate");
		SEL connect = @selector(scene:willConnectToSession:options:);
		Method method = delegateClass == Nil ? NULL : class_getInstanceMethod(delegateClass, connect);
		if (method == NULL) return;
		typedef void (*ConnectImp)(id, SEL, UIScene *, UISceneSession *, UISceneConnectionOptions *);
		ConnectImp original = (ConnectImp)method_getImplementation(method);
		IMP wrapped = imp_implementationWithBlock(^(id delegate, UIScene *scene, UISceneSession *session, UISceneConnectionOptions *options) {
			original(delegate, connect, scene, session, options);
			NSSet<UIOpenURLContext *> *links = options.URLContexts;
			if (links.count == 0 || ![delegate respondsToSelector:@selector(scene:openURLContexts:)]) return;
			dispatch_async(dispatch_get_main_queue(), ^{
				[(id<UISceneDelegate>)delegate scene:scene openURLContexts:links];
			});
		});
		method_setImplementation(method, wrapped);
	}];
}

int main(int argc, char * argv[]) {
	KairosReplayLaunchLinks();
	ffi::start_app();
	return 0;
}
