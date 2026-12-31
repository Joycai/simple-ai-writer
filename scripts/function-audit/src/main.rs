//! One parse per production file. Return positions, never project source, to Node.
use std::io::Read;
use syn::spanned::Spanned;
use syn::visit::{self, Visit};
use syn::{
    Attribute, ExprClosure, Ident, ImplItemFn, ItemFn, ItemImpl, ItemMod, ItemTrait, TraitItemFn,
};

struct Functions {
    file: usize,
    depth: usize,
}

fn test_only(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|a| {
        (a.path().is_ident("cfg") && a.parse_args::<Ident>().is_ok_and(|i| i == "test"))
            || a.path().segments.last().is_some_and(|s| s.ident == "test")
    })
}

impl Functions {
    fn record(&self, name: &str, start: usize, end: usize) {
        println!(
            "{}\t{}\t{}\t{}\t{}",
            self.file, start, end, self.depth, name
        );
    }
}

macro_rules! function {
    ($visit:ident, $ty:ty) => {
        fn $visit(&mut self, f: &'ast $ty) {
            if test_only(&f.attrs) {
                return;
            }
            self.record(
                &f.sig.ident.to_string(),
                f.sig.span().start().line,
                f.block.span().end().line,
            );
            self.depth += 1;
            visit::$visit(self, f);
            self.depth -= 1;
        }
    };
}

impl<'ast> Visit<'ast> for Functions {
    fn visit_item_mod(&mut self, item: &'ast ItemMod) {
        if !test_only(&item.attrs) {
            visit::visit_item_mod(self, item);
        }
    }

    fn visit_item_impl(&mut self, item: &'ast ItemImpl) {
        if !test_only(&item.attrs) {
            visit::visit_item_impl(self, item);
        }
    }

    fn visit_item_trait(&mut self, item: &'ast ItemTrait) {
        if !test_only(&item.attrs) {
            visit::visit_item_trait(self, item);
        }
    }

    function!(visit_item_fn, ItemFn);
    function!(visit_impl_item_fn, ImplItemFn);

    fn visit_trait_item_fn(&mut self, f: &'ast TraitItemFn) {
        if test_only(&f.attrs) {
            return;
        }
        if let Some(body) = &f.default {
            self.record(
                &f.sig.ident.to_string(),
                f.sig.span().start().line,
                body.span().end().line,
            );
            self.depth += 1;
            visit::visit_trait_item_fn(self, f);
            self.depth -= 1;
        }
    }

    fn visit_expr_closure(&mut self, closure: &'ast ExprClosure) {
        if test_only(&closure.attrs) {
            return;
        }
        self.record(
            "<closure>",
            closure.span().start().line,
            closure.span().end().line,
        );
        self.depth += 1;
        visit::visit_expr_closure(self, closure);
        self.depth -= 1;
    }
}

fn main() {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input).unwrap();
    for (file, source) in input.split_terminator('\0').enumerate() {
        let parsed = syn::parse_file(source).unwrap_or_else(|e| panic!("Rust source #{file}: {e}"));
        if !test_only(&parsed.attrs) {
            Functions { file, depth: 0 }.visit_file(&parsed);
        }
    }
}
